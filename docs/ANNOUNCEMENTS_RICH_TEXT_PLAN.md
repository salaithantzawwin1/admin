# Announcements rich-text plan

## Goal

Give announcements the same picture and text-wrap power as the User Manual,
and fix the security bugs found on the same path. Work goes commit by commit
in this order: A, then B, then E(24-25), then D(15-16), then C, then D(rest),
then F, then G, then E(26). Each commit is built and tested on Testing before
the next one starts. Production is never changed without your approval.

## Decisions made

1. Any user with `announcements.manage` may add pictures to an announcement.
   The upload records who uploaded it (audit).
2. Announcements get no fonts and no colours. The shared editor gets separate
   switches: links, emoji, fonts, colours. Announcement turns links and emoji
   on, fonts and colours off.
3. The picture ticket stays in one server process (in-memory). One backend
   instance only. The limit is written in code comments.
4. The rescue hack for trapped text is removed after a dry-run count.
5. Announcements get a plain-text search column, filled by backfill.
6. The editor keeps `execCommand`. No new library. If the editor steps become
   unstable, we stop and ask before any switch to TipTap.
7. The ANN code is given at publish, not at create. `Announcement.code`
   becomes nullable. The claim is atomic (see step 2 below).
8. Empty draft notices older than 24 hours are deleted by a job, with their
   files. The count today is 0.
9. Manual QA checklist (step 7) applies to every commit that changes the UI,
   with before and after screenshots.

## Step A — sanitizer and the double-escape repair

Code (done, tested; on Testing :8030, not yet on production):

- `escapeText` escapes only a bare `&`. An `&` that already starts a known
  entity (`&nbsp;`, `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, numeric) is kept.
  A save no longer adds one more escape layer.
- Picture `src` must be `/api/attachments/<uuid>/download` only. Remote
  `https://` pictures are dropped. This is a change for the manual too; the
  dry run found 0 manual rows with an `https://` picture src.
- A picture may show only if its id belongs to this body. Announcements pass
  their own attachment ids on update. The manual passes its own page ids.
  A new announcement shows no picture on create (it has no id yet).
- Width survives only at a step of 5 (10, 15, ... 100), the steps the reader
  CSS has rules for.
- `htmlToText` drops `<figcaption>` with its picture, so a picture name no
  longer leaks into the Telegram mirror.
- Separate sanitizer switches: `images`, `fonts`, `colors`, `attachmentIds`.
  Announcements: images on, fonts off, colours off. Manual: all on.

Tests: `security.test.ts` 25 passed. `manual.test.ts` 51 passed.
`announcement-end-date` 16, list-order 5, scheduled-publish 5,
chat-sends 6, escalation 16, inbound-capture 12, past-fifty 6,
read-stats 7 — all passed. The two `mine-visibility` /
`mine-pagination` tests fail on the base commit too (loader error in the
controller decorator), so they are not caused by this change.

Data repair (SQL run on production 2026-12-14, after a backup):

- File: `scripts/server/repair-double-escape.sql`. It changes data. It is
  idempotent (passes until a fixed point) and wrapped in one transaction.
  Backup first: `/opt/admin/backups/pre_repair_double_escape_20261214_1003.sql.gz`.
- Dry-run counts, production: manual 8 rows, 2 with `&amp;amp;`, 1 with
  `&amp;nbsp;`, 0 with other double escapes. Announcements: 1 row, 0 affected.
  Testing: 0 affected.
- The `cover-page` manual page held `&amp;amp;nbsp;` (two layers). The repair
  turned it into `&nbsp;`, which the reader shows as a space.
- Result after the run: manual left 0, announcements left 0. The file's
  final check first used the wrong patterns (it counted single-escaped
  forms); that check was corrected in commit `68b57f7` and the file was
  run again to confirm 0 and 0.
- Literal newline count in stored announcement content: 0 rows. So removing
  `whitespace-pre-wrap` later cannot break a line break today.
- Empty drafts older than 24 h: 0.

**Done: the SQL was approved, backed up, run, and verified at 0 and 0.**

## Step B — attachments and tickets

- `listByAnnouncement` gets a permission check.
- `attachments.download()` announcement branch is filled in. Ticket path
  allows `(docs|download|raw)?` (see plan item in D).
- Report first: how many attachment rows have no owner column set in
  production. `download()` now denies files with no owner set (production count was 0, decided 2026-12-14).

## Step 2 detail — ANN code at publish

- `create()` no longer takes a number. `code` becomes nullable, unique kept.
- `publish()` claims the code and the status in one atomic update:
  `updateMany({ id, status in [DRAFT, SCHEDULED] })` sets status PUBLISHED and
  the next ANN number. If the claim returns 0 rows, the publish is refused
  (another admin already published it). This stops a double publish.
- The code is claimed BEFORE `deliverPublished`, so the Telegram card and the
  audit log carry the code.
- Every place that shows or searches `code` must handle null: admin list
  search, modal titles, confirm dialogs, audit log, duplicate ("from ..."),
  Telegram card.

## Step E (24-25) — ticket store and upload checks

- Document the in-process ticket limit (one backend instance).
- `MediaTicketDto` regex stays `/api/...`, plus the ticket-path check.
- Upload checks bytes against the declared type (`sniffAnyImage`,
  `imageSize` from `util/image-sniff.ts`).

## Step D (15-16) — editor preview ticket

- The preview ticket logic lives here, not in E. The editor preview replaces
  picture paths with ticket URLs before it shows them.

## Step C — drafts cleanup job

- A job (cron or on-load cleanup) deletes empty DRAFT notices older than
  24 hours, with their files. Count today: 0, so this is safe to add.

## Step D (rest) — editor

- `emit()` writes ticket URLs. `deleteImage` no longer adds a `<p>`.
  Caption is the alt text. Paste of pictures is handled.
- Editor switches split: links, emoji, fonts, colours (see decision 2).

## Step F — reader

**Status: DONE on Testing :8030 (commit `3a5bce7`, pushed; not on
production).**

- Reader shows pictures. `whitespace-pre-wrap` is removed only after the
  dry-run count above (0 rows today).
- Both announcement readers (employee detail and admin detail) dropped the
  `whitespace-pre-wrap` class; pictures render through `.rich-content`.
- Before/after screenshots for the reader change are in
  `docs/screenshots/` (`e26-reader-before.png`, `e26-reader-after.png`).

## Step G — search column

**Status: DONE on Testing :8030 (commit `3a5bce7`, pushed; not on
production).**

- Add plain-text column to announcements, backfill from `htmlToText`,
  index it, search it in `listAll`.
- `searchText` holds `htmlToText(content)`. `create()`/`update()` keep it in
  sync from the same sanitized body. Migration
  `20261215090000_ann_code_at_publish_search_text` backfills it and adds
  `announcements_searchText_idx`. `listAll` search matches `searchText`
  instead of the HTML markup.

## Step 2 — ANN code at publish (status)

**Status: DONE on Testing :8030 (commit `3a5bce7`, pushed; not on
production).**

- `code` is nullable, unique kept. `create()` takes no number.
- `publish()` and the lifecycle cron claim the code and the status in one
  atomic `updateMany`, before `deliverPublished`. The scheduled rollback
  clears a never-delivered code.
- Verified on :8030: a scheduled notice claimed `ANN-202612-0060` at cron
  publish; the `ANNOUNCEMENT_PUBLISHED` audit (`via: schedule`) and the
  `ANNOUNCEMENT_PHOTOS_TELEGRAM` audit both carry the code, and a chat-send
  row was recorded. Manual publish verified the same way (`ANN-202612-0059`).

## Step E (26) — final checks

**Status: DONE 2026-12-14 on Testing :8030. Production deploy still needs
separate approval — nothing was deployed to production.**

- Full backend suite (`backend/test/*.test.ts`, 109 files) run on the
  server: 89 pass, 5 pre-existing failures outside announcements
  (`car-odometer-pending-photo`, `car-panel-requester-delay`,
  `latest-guard-shared`, `messages-composer-answerable`,
  `telegram-odo-reject-templates` — all source-pin checks on unrelated
  pages; these fail on the base commit too and are not caused by this
  plan), and 15 files marked skip by the runner because they print a
  `SKIP` line (each still reports 0 failed checks).
- One failure WAS caused by Step 2 and is fixed in this commit:
  `announcement-escalation` (F9 cases) — its fake Prisma returned
  `count: 0` for every `updateMany`, so the new atomic publish claim read
  as "already published by someone else". The fake now honours the claim
  (`status in [DRAFT, SCHEDULED]`, applies the claimed data) and mints the
  code through a numbering double. Suite: 16 passed, 0 failed.
- Announcement-relevant suites all pass: attachments 16, chat-sends 6,
  draft-cleanup 14, end-date 16, escalation 16, inbound-capture 12,
  list-order 5, mine-pagination 7, mine-visibility 8, past-fifty 6,
  read-stats 7, scheduled-publish 5, manual 51, security 25,
  media-ticket 14, ticket-path-upload 10.
- Step F/G/Step 2 were also verified live on :8030 (draft has null code and
  a filled `searchText`; publish claims the code; search finds the body
  text; reader no longer carries `whitespace-pre-wrap`).

## Follow-up — reader/editor bare-fetch fixes

**Status: DONE on Testing :8030 (commits `09cf8bd`, `b320c00`, `fe63ba7`,
`9d9bdab`, pushed; not on production). Production deploy still needs
separate approval — nothing was deployed to production.**

- Readers (`09cf8bd`): a stored body holds plain paths
  (`/api/attachments/<id>/download`), and an `<img>` cannot send the session
  header, so the bare path always failed first (console 401) before any swap
  ran. `TicketedBody` (new) and the manual reader now blank every attachment
  `src` before the browser can fetch it, stash the plain path in
  `data-src-path`, mint one ticket per path, and set `src` only from the
  minted ticket URL. No request is sent before the ticket lands.
- Editor paste/upload (`b320c00`): the watcher used to re-mint ticketed
  `src`s (the DTO rejects `?ticket=` in a path, so 400) and the paste
  inserts fell back to the bare stored path (401). Ticketed `src`s are now
  skipped, blank-`src`/`data-src-path` pictures are rescued, and paste and
  upload inserts use a blank `src` until the ticket lands.
- Save swaps (`fe63ba7`, `9d9bdab`): `emit()` and `restoreStoredPaths` used
  to swap ticketed URLs back to stored paths on a live detached clone via
  `img.src`. A detached clone still fetches, so the bare path 401'd even
  though the clone was never inserted. Both now parse inert (`DOMParser`)
  and `setAttribute`: no fetch, and the stored body keeps plain paths only.
  The editor fill also blanks attachment `src`s inertly before they enter
  the live DOM, and the watcher re-emits when a ticket lands so a pasted
  picture survives a save instead of being dropped by the sanitizer.
  Full-frontend audit: the only remaining `img.src =` assignments set minted
  ticket URLs on live elements (manual reader, `TicketedBody`, editor
  watcher); no detached/live clone save swap remains.
- Verified on :8030: manual reader and editor prefill (ticketed 200, no bare
  fetch); manual paste + save (console clean, 400 = 0, bare 401 = 0; stored
  body has plain paths only, no `?ticket=`, no `data-src-path`);
  announcement edit paste + save (upload 201, ticket 201, ticketed 200;
  stored body carries the new plain path, no ticket URL). Test attachments
  were deleted from the testing DB and the test bodies restored.

## Follow-up — font size picker

**Status: DONE on Testing :8030 (commit `60d5b49`, pushed; not on
production). Production deploy still needs separate approval.**

- The shared editor (`RichTextEditor`) shows an "A Size" picker in the
  manual and announcement editors. A selection is wrapped in
  `<span style="font-size: Npx">`; with no selection (caret only) the size
  goes on the nearest block (`p`/`div`/`h2`/`h3`/`li`), read-modify-write
  so a chosen family/colour is not wiped.
- Server side: the new `fontSizes` sanitize option keeps only the fixed
  MS Word size list on `p`/`div`/`h2`/`h3`/`li`/`span`, rebuilt from the
  list (never copied raw). Sizes: 8, 9, 10, 11, 12, 14, 16, 18, 20, 22,
  24, 26, 28, 36, 48, 72 px (plain numeric labels, no word labels).
  Manual and announcement services enable it; announcement create still
  drops pictures as before.
- Verified on :8030: selection sizing (manual 20px, announcement 24px)
  saved and read back; caret-only sizing (no selection, caret in text)
  saved on the block (`<p style="font-size: 18px">`, then 10px after the
  Word-list change). `security.test.ts` 25 passed, 0 failed (fixed Word
  list kept on `p`/`span`; off-list, `em`, `expression`, `position: fixed`
  dropped; gated off without `fontSizes`). Test bodies restored after
  the checks.
- Note: older saved bodies may still hold pre-Word-list sizes (for
  example 32px spans on `cover-page` from the first picker). They stay
  stored as-is; only new picks use the Word list.
- Manual QA (desktop 1280x800 and phone 390x844, screenshots in
  `docs/screenshots/`):
  - `fontsize-qa-desktop.png`: manual editor toolbar shows
    "Aa Font..." and "A Size..."; the "Administration Management
    System" heading sits at 36px (caret-only on the block, not saved).
  - `fontsize-qa-phone390.png`: at 390px the toolbar wraps to two
    rows and "A Size..." stays visible and tappable; no horizontal
    clipping of the picker.
  - `fontsize-qa-reader-my.png`: manual reader shows Myanmar text
    (with diacritics) rendering correctly.
  - Checklist comparison: desktop + 390px phone — pass; Myanmar
    diacritics in the reader — pass; picture float/widths — not
    re-checked here (unchanged by this commit; reader figure is
    `float: left` at 40% on `telegram-bot`). Before/after pair: this
    commit adds the picker, so the screenshots above are the
    "after" state.
- Keyboard picture select is now implemented: Tab reaches a picture
  (tabindex="0"), Enter/Space selects it and opens the image
  controls, ArrowUp/ArrowDown move focus between pictures, Escape
  clears the selection. The first check on :8030 used synthetic
  (dispatched) keyboard events only, which passed. A real-keyboard
  re-check with Playwright `press` found that the preview browser
  was hidden (`document.hasFocus()` false), so no real key reached
  the page at all — that is a test-environment limit, not proven
  editor behaviour. Two real gaps were still fixed so real keys
  work in a visible browser: Tab inside contentEditable now moves
  focus to the next picture (Chromium does not tab to the next
  tabbable picture inside the editing host), and Escape/Delete now
  also fire when the focused picture is the target. The server
  sanitizer drops the tabindex attribute, so saved bodies are
  unchanged. A second real-keyboard attempt in the visible preview
  tab (re-opened and resized) still reports `document.hasFocus()`
  false and `visibilityState` hidden, and no real key reaches the
  page (a document keydown listener records nothing for Enter or
  Tab). The preview panel does not give the page OS focus, so a
  human keyboard check in a visible browser is still needed to
  close this item.

## Manual QA checklist (for every UI commit, with screenshots)

- Desktop and 390 px phone.
- Picture floats left and right at 25 %, 50 %, 70 %.
- Myanmar text with diacritics (stacked marks) inside and beside pictures.
- Keyboard picture select (Tab to the picture, Enter/Space, arrows).
- Before and after screenshots per commit that changes the UI.

## Follow-up: keyboard fresh-eyes review + Manual 1-12 (Testing DONE)

- Keyboard picture select fresh-eyes review fixes (RichTextEditor):
  Tab/Shift+Tab between pictures is no longer intercepted (the old
  handler swallowed Tab with no next picture, trapping focus and
  fighting the modal focus trap); Enter/Space no longer calls
  saveSelection() on the picture node; Escape returns focus to the
  editor so the modal does not also close; emit() strips
  tabindex/aria-pressed artefacts from the saved value (live DOM
  keeps them). Verified on :8030: picture tabindex=0, synthetic
  Enter selects (aria-pressed=true, outline), Tab is not prevented,
  Escape clears selection and keeps the dialog open, saved
  telegram-bot body carries no tabindex/aria-pressed and the plain
  attachment path only.
- Manual 1-12 implemented and verified on :8030 (Testing only;
  production :80 untouched):
  1. In-page heading TOC auto-built from h2/h3 with IntersectionObserver
     active highlight; phone drawer button collapses it.
  2. Search: server snippet already highlighted; body text now also
     marks the term in the reader (mark.manual-search-hit).
  3. Manual editor auto-save draft (localStorage per slug, debounced)
     + unsaved-changes warning (beforeunload + two-step Cancel) +
     saved/unsaved time in the footer; draft restore banner with
     Discard.
  4. Reader image lightbox (click to enlarge, Esc / click-out closes).
  5. Version history: every save snapshots the previous title/body/
     status into manual_versions; History panel lists who/when with
     Restore; restore itself snapshots the current state first.
  6. Per-heading anchor copy-link button beside the heading.
  7. Prev/next buttons already existed and still work.
  8. Helpful Yes/No + report-issue comment, audited as
     MANUAL_FEEDBACK_HELPFUL / MANUAL_FEEDBACK_NOT_HELPFUL (draft and
     missing pages refused).
  9. Bookmarks (localStorage) with a sidebar Bookmarks section.
  10. lastCheckedAt stamp + stale (>180d or never) badge in reader,
      search hits and Manual Pages; Mark reviewed (manual.manage).
  11. Print/PDF: cover page first, then every published page with
      page breaks and @page page numbers.
  12. Table insert in the editor toolbar; sanitizer keeps
      table/thead/tbody/tr/th/td (manual only, no attributes).
- Migration 20261215120000_manual_versions_checked adds
  manual_sections.lastCheckedAt and the manual_versions table.
- Tests on Docker images: security.test.ts 26 passed (incl. manual
  table kept with tables on, attrs dropped, dropped without it,
  announcements never); manual.test.ts 60 checks passed (incl.
  snapshot on update, restore, feedback audit, mark-checked).
  Frontend typecheck passes. On :8030: draft auto-save + unsaved
  banner verified, Discard clears draft and closes, table saved as
  <table><tbody><tr><th>A</th><td>B</td></tr></tbody></table>,
  version list + restore verified via API, test bodies restored
  (introduction = <p>D15 test</p>). Human real-keyboard check in a
  visible browser is still pending (preview panel has no OS focus).

## Follow-up: version retention cap + feedback counts (Testing DONE)

- Version history retention cap: MANUAL_VERSION_CAP = 50 per
  manual page. Every snapshot (update and restore) runs through
  createVersionAndPrune, which deletes the oldest versions beyond
  50. Verified on :8030: 55 saves on introduction left exactly 50
  versions; DB count = 50.
- Feedback counts on Manual Pages: listAll now merges
  feedbackHelpful / feedbackNotHelpful counts from the audit log
  (MANUAL_FEEDBACK_HELPFUL / MANUAL_FEEDBACK_NOT_HELPFUL, grouped by
  recordId) and the chapters screen shows "👍 n · 👎 n" when a page
  has any vote. Verified on :8030 after one test vote on
  introduction (👍 1 · 👎 0 shown; unvoted pages show nothing).
- manual.test.ts 64 checks passed (cap at 50, oldest pruned first,
  counts on the manage list, zero counts when unvoted).
  Frontend typecheck passes. Test body restored
  (introduction = <p>D15 test</p>). Production :80 untouched.

## Follow-up: TOC panel collapse + X/Y page index (Testing DONE)

- Desktop TOC collapse: a "◀ TOC ပိတ်" button above the contents
  card hides the whole aside (lg:hidden, grid drops the 260px
  column) and leaves a sticky vertical "▶ TOC" strip on the far
  left. The choice persists in localStorage
  (ams_manual_toc_collapsed). Phone behaviour is unchanged: the
  existing drawer button still opens/closes the list, and the
  desktop collapse/expand controls are lg-only, so a stored
  collapsed preference can never hide the phone drawer.
- Page index: "X / Y" (for example "2 / 7") sits between the
  Prev/Next buttons, from the flattened TOC order, with an
  aria-label "Page X of Y". It keeps working when the TOC is
  collapsed because it reads the flat list, not the sidebar.
- Verified on :8030 desktop (1281px): index "2 / 7" on
  telegram-bot; collapse -> aside display none, expand strip
  visible, stored=1; expand -> aside back, stored=0. Screenshot
  docs/screenshots/manual-toc-collapsed-desktop.png.
- Verified on :8030 phone 390x844: desktop controls hidden,
  mobile drawer button visible, drawer opens (wrap block,
  aria-expanded true), index "2 / 7" still shown, no horizontal
  overflow (scrollWidth 380). Screenshot
  docs/screenshots/manual-toc-phone390.png. Frontend typecheck
  passes. Production :80 untouched.

## Follow-up: first-page index, keyboard shortcuts, TOC scroll fix (Testing DONE)

- Index on the first page: condition changed pageIndex > 0 to
  pageIndex >= 0, so introduction now shows "1 / 7".
- Keyboard shortcuts in the reader: "/" focuses and selects the
  search box; "[" toggles the desktop TOC collapse; ArrowLeft /
  ArrowRight open the previous / next page. Guards: keys are
  ignored while typing in any input, textarea, select or
  content-editable field, while the edit drawer or lightbox is
  open, and with Ctrl/Meta/Alt held. The search box is now a
  native input so the "/" shortcut can focus it.
- TOC collapse scroll jump FIXED: toggleTocCollapsed captures the
  content start offset (getBoundingClientRect().top + scrollTop)
  before flipping state and restores it in requestAnimationFrame,
  so closing or opening the TOC keeps the reading position
  instead of jumping to the top. Page navigation still scrolls
  to the top by design.
- Verified on :8030 desktop (1281px): "1 / 7" on introduction;
  synthetic ArrowRight -> telegram-bot; "[" collapses and
  expands (localStorage 1 -> 0); "/" focuses the search input;
  ArrowLeft returns to introduction; ArrowRight typed inside the
  search box does NOT change page. Collapse at scrollTop 254
  kept the position (footer stayed mid-viewport, no jump to 0).
- Verified on :8030 phone 390x844: "1 / 7" then "2 / 7" after
  ArrowRight, "/" focuses search, "[" typed inside the search
  box is ignored, mobile drawer stays closed, no horizontal
  overflow (scrollWidth 380). Screenshot
  docs/screenshots/manual-keyboard-phone390.png.
  Frontend typecheck passes. Production :80 untouched.
  Note: synthetic key events only — the preview panel has no OS
  focus, so a real-keyboard check in a visible browser is still
  recommended.

## Follow-up: feedback comments on Manual Pages (Testing DONE)

- New manage-only endpoint GET /manual/manage/sections/:slug/feedback
  (listFeedback): returns commented votes for one page, newest
  first, capped at 100. Plain votes without a comment are not
  listed (they stay as the 👍/👎 counts). Missing audit model
  degrades to an empty list; a missing page 404s.
- Manual Pages screen: every chapter/page row now has a
  "💬 Feedback" button (pages show "💬 ပြဿနာ N ခု" when
  not-helpful votes exist). It opens a modal listing each
  comment with helpful/problem label, reporter username and
  Yangon time; empty state explains votes exist but no comments.
- manual.test.ts 70 checks passed (2 commented votes listed,
  newest first, username carried, empty for uncommented page,
  404 for missing page). Frontend typecheck passes.
- Verified on :8030: posted a test problem report on
  introduction ("8030 TEST: login steps unclear"); the manage
  list shows 👎 1 and the Feedback modal lists the comment with
  reporter sysadmin and time. Screenshot
  docs/screenshots/manual-feedback-comments.png.
  Production :80 untouched.

## Follow-up: UI/UX audit fixes (Testing DONE)

- Manual Pages touch targets: move up/down buttons are now
  min 36x36px (reported 40px tall), Feedback buttons are
  min-height 36px and have hover bg; feedback buttons gained
  per-page aria-labels ("Feedback comments for <title>").
- TOC expand/collapse scroll: toggle now restores the exact
  scrollTop (double rAF) instead of anchoring on the content
  column start, which moved when the grid switched columns.
  Verified on :8030: scrollTop 100 stays 100 after collapse
  and after expand (stored 1 -> 0).
- Reader header: page pill "📄 X / Y" above the search box
  (also kept between Prev/Next at the foot) plus a desktop-only
  shortcut hint "/ search · [ TOC · ←→ page"; the hint is
  hidden on phone (sm:inline) where there is no keyboard.
- Verified on :8030 desktop: header "📄 2 / 7", hint visible,
  feedback buttons 36px, move buttons 36px wide. Phone 390px:
  header index visible, hint hidden, mobile drawer visible
  and closed, no horizontal overflow (scrollWidth 380).
  Screenshots docs/screenshots/uiux-fix-manage.png and
  docs/screenshots/uiux-fix-phone390.png. Frontend typecheck
  passes. Production :80 untouched.

## Follow-up: un-nested Pages button, visible Slug + Live Preview (Testing DONE)

- Reader header Pages: the nested <Link><Button> is now a single
  styled <Link> (same ghost chrome), so there is exactly one
  focusable control to /manual/manage.
- ManualEditor: Slug stays read-only but is now visible next to
  Status with a "/manual/<slug>" helper; the value comes from the
  slug prop (the API never accepted a slug change) — shown, not
  editable, so a page URL can never silently break.
- ManualEditor: two-column editor/preview on lg (editor left,
  sticky Live Preview right, max-w-4xl modal). Preview renders
  via TicketedBody so attachment images mint tickets exactly as
  in the reader — no bare download fetch, no ?ticket= stored.
  Titles, Published/Draft badge, character count and updated
  time update live. On phone the preview stacks below the editor.
- Verified on :8030 desktop: Pages is a plain link (no nested
  button); editor opens with slug input = telegram-bot, Live
  Preview column visible with the QR image ticketed; console
  clean. Phone 390px: Pages link single, header index shown,
  editor + preview stacked, page width = 390 (no overflow).
  Screenshots docs/screenshots/uiux2-editor-desktop.png and
  docs/screenshots/uiux2-editor-phone390.png. Frontend
  typecheck passes. Production :80 untouched.

## Follow-up: all-pages feedback inbox (Testing DONE)

- Manual Pages header now has a 💬 ပြဿနာများ (N) button (N = total
  👎 votes across all pages) opening one inbox modal: every commented
  reader vote from every page, newest first, tagged with its page
  (📄 title chip), reporter and time.
- New manage-only endpoint GET /manual/manage/feedback ->
  listAllFeedback(): commented votes only, newest 200 scanned,
  joined to manualSection for slug/title; degrades to [] without
  the audit model. Per-page modal unchanged; clicking a page chip
  in the inbox opens that page exact Feedback modal.
- Checks: manual.test.ts 74 checks, 0 failed (4 new inbox checks:
  all commented votes returned, newest first + page tag,
  car-request rows included, reporter carried); frontend
  typecheck passes. On :8030 the header shows ပြဿနာများ (1); the
  inbox lists the 8030 TEST problem report on the နိဒါန်း page with
  its chip; the chip opens the per-page Feedback modal for that
  page. Screenshot docs/screenshots/manual-inbox-desktop.png.
  Production :80 untouched.

## Follow-up: reporter full name on feedback (Testing DONE)

- Feedback rows previously showed only the login username. Both the
  all-pages inbox and the per-page Feedback modal now show the
  reporter as "Full Name (username)" (hover title: "Login: <name>"),
  falling back to the username, then "Unknown user".
- Backend: ManualFeedbackRow gains fullName. listFeedback and
  listAllFeedback select audit userId and resolve display names via
  reporterNames() — one batched User lookup by userId, then by
  username (older rows / renamed accounts still resolve; missing
  users keep the stored username). Degrades to username-only when
  the user model is unavailable.
- Checks: manual.test.ts 77 checks, 0 failed (3 new: inbox and
  per-page rows carry the full name; a second reporter resolves by
  userId). Frontend typecheck passes. On :8030 the inbox and the
  per-page modal both show "System Administrator (sysadmin)".
  Screenshot docs/screenshots/manual-feedback-who-desktop.png.
  Production :80 untouched.

## Follow-up: feedback inbox no longer skips old comments (Testing DONE)

- Bug: listAllFeedback scanned the newest 200 feedback rows and then
  dropped the ones without a comment. A run of plain 👍/👎 votes
  could hide older problem reports. listFeedback had the same
  pattern with take: 100.
- Fix: the comment filter now runs in Postgres —
  `newValue: { path: ["comment"], not: Prisma.AnyNull }` — so only
  commented rows are read. take stays 100/200 as an inbox page
  size, but it now counts problem reports, not votes. The app-side
  comment check stays as a defensive trim.
- Checks: manual.test.ts 81 checks, 0 failed (4 new: 260 plain
  votes add no inbox rows; old car-request and introduction
  problem reports stay; per-page feedback keeps its old report).
  The test mock implements the same Json path filter.
- Real DB proof on :8030: 220 plain votes posted on the
  introduction page (223 feedback audit rows in total, more than
  the old 200 cap). GET /manual/manage/feedback still returns the
  old report ("8030 TEST: login steps unclear", sysadmin) and the
  Manual Pages inbox shows it. Screenshot
  docs/screenshots/manual-inbox-voteflood.png. Production :80
  untouched.

## Follow-up: "load older" paging in the feedback inbox (Testing DONE)

- The inbox still read 200 commented rows, so with more than 200
  comments the older ones were unreachable. listAllFeedback now takes
  an optional cursor (last row id already shown): orderBy
  [{createdAt desc}, {id desc}], take MANUAL_FEEDBACK_PAGE (200),
  cursor + skip 1. GET /manual/manage/feedback?cursor=<id> serves the
  next older page; the JSON stays a plain array (a short page means
  the end).
- Manual Pages inbox: "↓ ပိုဟောင်း ကြည့် (Load older)" button under the
  list while a full page came back, a footer line "ပြသနေသည် N ခု ·
  နောက်ထပ် ရှိသေးသည် / အားလုံး ပြပြီး", and appending instead of
  replacing rows.
- Checks: manual.test.ts 86 checks, 0 failed (5 new: first page 200
  rows, no blank rows, cursor returns only the last 9, no overlap,
  oldest seeded report reachable). Frontend typecheck passes.
- Real DB proof on :8030: 210 marked comments seeded on the
  car-request page. API: page 1 = 200 (PAGING TEST #210 .. #11),
  cursor page 2 = 11 with the old report. UI: badge (211), inbox opens
  with 200 rows + button, one click appends to 211, the old
  "8030 TEST: login steps unclear" report is visible, button gone.
  Screenshot docs/screenshots/manual-inbox-load-older.png. The 210
  seeded comments were deleted from the test DB afterwards (2 feedback
  rows left). Production :80 untouched.

## Follow-up: "load older" paging in the per-page Feedback modal (Testing DONE)

- The per-page Feedback modal still read 100 commented rows, so a
  page with more than 100 problem reports hid the older ones.
  listFeedback(slug, cursor?) now pages like the inbox:
  orderBy [{createdAt desc}, {id desc}], take
  MANUAL_PAGE_FEEDBACK_PAGE (100), cursor + skip 1.
  GET /manual/manage/sections/:slug/feedback?cursor=<id> serves the
  next older page (plain array; a short page means the end).
- The modal got the same controls as the inbox:
  "↓ ပိုဟောင်း ကြည့် (Load older)" while a full page came back, rows
  appended, and the "ပြသနေသည် N ခု · နောက်ထပ် ရှိသေးသည် / အားလုံး ပြပြီး"
  footer.
- Checks: manual.test.ts 91 checks, 0 failed (5 new per-page paging
  checks: 100 rows, next 100, last 8, 208 unique ids, oldest report
  reachable). Frontend typecheck passes.
- Real DB proof on :8030: 105 marked comments seeded on the
  car-request page. API: page 1 = 100 (PAGE PAGING TEST #105 .. #6),
  cursor page 2 = 5 (#1). UI: modal opens with 100 rows + button, one
  click appends to 105, the oldest report is visible, button gone.
  Badge (106). Screenshot
  docs/screenshots/manual-page-feedback-load-older.png. The 105
  seeded comments were deleted from the test DB afterwards (2 feedback
  rows left). Production :80 untouched.

## PRODUCTION deploy :80 (2026-12-14 17:5x UTC) — DONE

- Approval: user asked to ship the Manual module to :80, with rollback A
  (code-only) if anything failed. No failure occurred.
- Pre-deploy backups: backups/ams-prod_2026-12-14_175140.sql.gz
  (94 tables, 728K) and backups/ams-uploads_2026-12-14_175141.tgz
  (158 files, 24M).
- Migration dry-run: that dump restored into a scratch database
  (ams_dryrun in ams-test-db-1), then `prisma migrate deploy` ran there.
  Result: 141 migrations applied, "All migrations have been
  successfully applied"; announcements.searchText present and backfilled
  1/1, manual_sections.lastCheckedAt present, manual_versions and
  notification_deliveries created, 8 manual pages intact. Scratch DB
  dropped.
- Deploy: NO_PULL=1 bash scripts/server/deploy-prod.sh (HEAD was 3
  commits ahead of origin/main; the extra commits 8bf62ea, da09476 are
  docs-only, so the shipped code equals the pushed main ce60c63).
  Night gate passed, images built and stamped (da09476), stack
  recreated, uploads volume guard OK.
- Verification: /api/health status ok (db up, uploads ok, 158 files,
  64 refs); _prisma_migrations 141 finished, newest
  20261215140000_p3_8_comment_visibility; prod DB has manual_versions,
  lastCheckedAt, searchText (1/1 announcements filled); 8 manual pages,
  0 version rows, 0 feedback votes (fresh feature); frontend bundle
  carries "ပိုဟောင်း ကြည့်", ams_manual_draft and
  ams_manual_toc_collapsed; backend dist has listAllFeedback and
  manualVersion; http://192.168.100.117/ → 200, /manual → /login (auth
  gate normal). Backend log: no errors.
- Not verified: signed-in click-through on :80 (no production password
  used here). Needs a human pass with Ctrl+Shift+R.
- Rollback A (unused, still valid): git checkout ce60c63,
  BUILD_COMMIT=<sha> build backend+frontend with
  compose.prod.yaml, up -d --no-deps backend frontend, back to main.
  All 10 applied migrations are additive, so old code runs on the new
  schema.

## PRODUCTION :80 smoke test with sysadmin — DONE

- Signed in as sysadmin on :80 (login API 201 from the page, token stored
  the way the app does; the preview panel cannot deliver real mouse/key
  events because the page is not focused, so buttons were activated with
  programmatic clicks).
- Reader: /manual/introduction loads, header index 1/8 and 2/8, TOC 8
  items, Print/PDF and Edit visible, "ဤစာမျက်နှာက အသုံးဝင်ပါသလား?" with
  👍/👎 and "ပြဿနာ တင်ပြရန်".
- Problem report: 👎 No → thank-you, then the form, comment posted
  (201), stored row has the comment and resolves the reporter as
  "System Administrator (sysadmin)".
- Editor: Edit opens with read-only Slug = introduction and the Live
  Preview column; a body edit set the dirty banner, Save persisted the
  new body (API showed the marker) and wrote a version snapshot;
  removing the marker and saving again restored the original body
  (3109 chars).
- Manual Pages: header "💬 ပြဿနာများ (2)", inbox modal lists the problem
  report with full name and page chip, the chip opens the per-page
  Feedback modal for နိဒါန်း.
- Test data removed: 2 feedback rows and 2 version snapshots deleted;
  feedback rows 0, version rows 0, introduction body back to 3109
  chars. /api/health ok afterwards.
- No rollback needed.

## Follow-up: remaining UI/UX audit items (Testing DONE)

- Manual Pages row actions: the ↑/↓ pair is now one bordered
  segmented control, separated from Edit (gold primary), Reviewed
  (ghost) and Delete (red outline); + Page stays on the chapter row.
  Deleting no longer sits next to a small arrow.
- Collapsed TOC strip: gold bar (40x66, amber border) with ▶ and a
  vertical TOC label and a Burmese tooltip, so it reads as a control
  instead of a faint sliver. Still lg-only; phone uses the drawer.
- Editor: "🖼 Add screenshot" moved out of the footer (where it sat
  next to Save) to the Content label row, directly above the editor
  it inserts into. The footer now shows the saved/unsaved status on
  the left and History/Cancel/Save on the right.
- Phone reader: the "Mark reviewed" pill is nowrap and shows the
  short label "Reviewed" below sm; the stale/never-checked text is
  nowrap too, so the meta line wraps as whole pills, not squeezed
  words.
- Checked on :8030 desktop 1281px and phone 390x844: move pill
  74x42 with 36px buttons, Edit bg rgb(201,162,39), Delete red;
  TOC strip gold 40x66 visible after collapse; editor shows one
  Add screenshot button above the editor, footer has History |
  Cancel | Save; phone row actions wrap onto their own full-width
  line with no card-level horizontal scroll (0 of 5 cards
  overflowing) and page width 390; phone meta row 2 lines with the
  Reviewed pill 72x26 on one line. Frontend typecheck passes.
  Screenshots docs/screenshots/uiux3-{manage-desktop2,
  manage-phone390b,toc-strip-desktop,reader-phone390,
  editor-desktop}.png. Production :80 untouched.

## PRODUCTION :80 deploy of the UI/UX fix — DONE

- Backups first: backups/ams-prod_2026-12-14_182304.sql.gz (96
  tables, 732K) and ams-uploads_2026-12-14_182304.tgz (158 files,
  24M).
- Migration check before the deploy: the checkout carried one
  migration prod did not have yet — 20261215150000_
  asset_serial_unique_raceproof, from the assets work in 7c29606
  (adds assets.serialNumberNormalized, a partial unique index, and
  blanks a serial only when two rows share the normalized key). A
  dry run on a scratch database restored from the fresh dump applied
  it cleanly: 141 → 142 finished migrations, column and
  assets_serial_key_idx present, 0 rows lost a serial. Prod has 3
  assets and 0 duplicate serial groups, so the data change was empty.
- Deploy: NO_PULL=1 bash scripts/server/deploy-prod.sh on checkout
  27e0d37 (the manual UI/UX commit e9e302c plus the assets and
  procurement commits that landed after the previous deploy). Both
  images rebuilt with BUILD_COMMIT=27e0d37, provenance check OK,
  uploads volume guard OK, night gate green, SSE auth gate PASS,
  backend boot applied the migration.
- Verification: /api/health ok (db up, uploads ok, 158 files, 64
  refs); _prisma_migrations 142 finished, newest
  20261215150000_asset_serial_unique_raceproof;
  assets.serialNumberNormalized and assets_serial_key_idx present;
  assets 3 rows, 0 without a serial; GET /api/assets 200 with 3
  items; http://192.168.100.117/ → 200; no error lines in the
  backend log.
- Signed-in UI check on :80 (sysadmin, :80 keeps the session): the
  Manual Pages rows show the move pill apart from Edit/Reviewed/
  Delete (+ Page), the collapsed TOC strip is the gold ▶ TOC bar
  (40x66, rgb(201,162,39)) at 1281px, and /procurement renders with
  no error banner. Screenshots docs/screenshots/prod-uiux3-{manage,
  toc-strip}.png.
- Rollback A not used. It stays valid: git checkout 27e0d37 is the
  deployed build; to go back, check out ce60c63 (or the previous
  da09476), rebuild backend+frontend with BUILD_COMMIT=<sha>, then
  up -d --no-deps backend frontend. Migration 20261215150000 is
  additive and old code ignores the new column, so old code runs on
  the new schema.

## Phone 390px pass on :80 — Announcements, Car Requests, Procurement, Messages

- Announcements: no page overflow (390), the New announcement button,
  the filter pills and the card actions (Duplicate / Pin / Read stats)
  all fit; only the header title truncates, which is intended.
- Car Requests: FOUND AND FIXED. The tab row was 368px wide inside a
  356px card, so the Usage tab was clipped by 12px and the labels
  broke onto two lines. Below sm the four tabs are now a 2x2 grid
  (each 176x38, single line); sm and up keeps the one-row tab bar.
  After the fix the bar is 356 wide with no overflow, and the desktop
  row is unchanged (all four tabs on one line at 1281px).
- Procurement: the PR table is 732px wide inside its card and scrolls
  inside the card (scrollbar visible); the page itself does not
  scroll sideways. Left as is — a scrolling table is the intended
  pattern for six columns on a phone.
- Messages: list and an open chat both fit; the chat header buttons
  (bell / New message / Mark all read) stay on one row, the composer
  is 218px wide with Send at 301-365, and no element passes the right
  edge.
- Deploy: the fix is commit 5244ff7 on main, but HEAD also carried
  other work (procurement D19 currency, test 10 category gate and
  migration 20261215160000) that this request did not cover, so the
  production frontend was rebuilt from the commit :80 already runs
  (27e0d37) plus this one file, and only the frontend container was
  replaced. Backend, database and migrations were not touched
  (still 142 finished migrations). The outgoing chunks were archived
  first (3743 kept). The next full deploy of main picks the fix up
  from 5244ff7.
- Checks after the swap: :80 → 200, /api/health ok, frontend and
  backend stamps 27e0d37, the bundle carries the new tab classes,
  and the Car Requests tabs measure 2x2 with no overflow at 390px.
  Screenshots docs/screenshots/prod-uiux4-car-requests{,-list}-
  phone390.png and uiux4-{announcements,procurement,messages,
  messages-chat}-phone390.png.

## Car Requests list: doc number on one line at 390px — DONE

- The doc-number cell wrapped CAR-202612-0044 onto three lines in the
  phone list. The cell is now whitespace-nowrap in the requests list,
  the handover queue and the acknowledgements table, so the number
  stays on one line (114x19 at 390px) and the table scrolls inside its
  card as before (card 354, table 640, page width 380).
- Shipped the same way as the tab fix: commit a736b62 on main, and the
  :80 frontend rebuilt from 27e0d37 plus this one file, frontend
  container only. Backend, database and migrations untouched.
- Checks: :80 → 200, /api/health ok, stamps 27e0d37, doc numbers
  measure one line at 390px on :80. Screenshot
  docs/screenshots/prod-uiux5-car-requests-docno-phone390.png.

## Full deploy of main to :80 (20a46eb) — DONE

- Pre-check: tree clean, HEAD 20a46eb (one commit ahead of
  origin/main at the time), 143 migrations in the repo.
- Backups: backups/ams-prod_2026-12-14_185051.sql.gz (96 tables,
  732K) and ams-uploads_2026-12-14_185051.tgz.
- Migration dry-run: the first run used the old backend image (142
  migrations) and reported nothing pending, so the backend image was
  built from 20a46eb first and the dry run repeated. The copy went
  142 → 143, applying 20261215160000_test10_category_confirmation,
  and purchase_request_items gained categoryConfirmedById and
  categoryConfirmedAt. Both columns are nullable, so the 1 existing
  PR item was untouched.
- Deploy: NO_PULL=1 bash scripts/server/deploy-prod.sh on 20a46eb.
  Night gate green, both images stamped 20a46eb, provenance OK,
  uploads volume guard OK, SSE auth gate PASS, backend boot applied
  the migration.
- Verification: /api/health ok (db up, uploads ok, 158 files, 64
  refs); _prisma_migrations 143, newest
  20261215160000_test10_category_confirmation; both new columns
  present; assets_serial_key_idx still there; assets 3, announcements
  1, car_requests 165; :80 → 200; no error lines in the backend log.
- Signed-in UI check on :80 (build 20a46eb): Car Requests at 390px
  keeps the 2x2 tabs and one-line doc numbers; Manual Pages rows wrap
  with no card overflow; the reader shows the 72x26 Reviewed pill and
  hides the TOC strip on phone; /api/procurement/settings returns 200
  with currency MMK and the page shows no error; at 1281px the Car
  Requests tabs are back on one row and the procurement table fits.
  Screenshots docs/screenshots/prod-deploy20a46eb-{car-requests-
  phone390,procurement}.png.
- Rollback A not used. Still valid: git checkout 27e0d37,
  BUILD_COMMIT=27e0d37 build backend+frontend, up -d --no-deps
  backend frontend, back to main. The new migration is additive, so
  the older code runs on the new schema.
