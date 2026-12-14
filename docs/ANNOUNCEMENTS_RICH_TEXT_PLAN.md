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

## Manual QA checklist (for every UI commit, with screenshots)

- Desktop and 390 px phone.
- Picture floats left and right at 25 %, 50 %, 70 %.
- Myanmar text with diacritics (stacked marks) inside and beside pictures.
- Keyboard picture select (Tab to the picture, Enter/Space, arrows).
- Before and after screenshots per commit that changes the UI.
