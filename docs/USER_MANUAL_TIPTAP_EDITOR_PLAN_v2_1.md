# AMS User Manual — Tiptap Editor Migration Plan (v2.1)

## 0. Status

Updated 2026-12-19 after Testing (:8030) verification.

- Phase 0 (ESM spike) completed on 2026-12-19. Result: PASS (see "Phase 0").
- Phase 0 gaps closed on 2026-12-19 (version check, Docker build, shim drift check, duplicate-extension check). See "Phase 0 (gap closure)".
- Phases A-E implemented and deployed to Testing (:8030). Latest Testing build: `9415bca` (v2.1 gap commit `061961a`; save queue + table/image controls `628a164`; new-page Tiptap doc + help text `9415bca`).
- Phase C migration script and dry-run report exist; the production batch migration has NOT been run.
- Production has NOT been touched. Production deploy and Phase C migration still need approval.

### Completed v2.1 gaps (2026-12-19)

- **Backend update/autosave/restore:** optimistic lock `lockVersion` -> 409; transactional update + snapshot + audit; `autosave` flag rejects PUBLISHED with 400 and never changes status; 10-minute autosave snapshot throttle; 30-minute autosave audit aggregation; strict `validateBodyJson` before `generateHTML`; restore validates the selected version before writing any snapshot; newly created pages start with an empty Tiptap `bodyJson` doc (no false legacy banner).
- **Save queue/conflict/retry:** one in-flight save, latest-wins queue with fresh `lockVersion`; 409 and "Reload latest" drop pending saves, invalidate in-flight responses, and clear autosave/retry timers; "Overwrite" fetches the latest lockVersion, confirms, snapshots the server version first, and audits; manual save/close/discard/unmount clear queued work; temporary retry backoff (1s/2s/4s) plus manual Retry button; legacy banner requires explicit confirm before autosave/Save; beforeunload keepalive flush.
- **Editor controls:** Tiptap table borders visibly styled with a Table toolbar (add/delete row/column, merge/split, delete table, drag column resize); selecting a photo shows Size (10-100% step 5), left/center/right placement, and caption controls; image schema/validation allow `width`, `wrap`, `caption`; sanitized HTML round-trips `figure`/`img width`/`figcaption`; help text matches available controls.
- **Checks run:** `manual.test.ts` 90 checks / 0 failed; `manual-tiptap.test.ts` 23 / 0 failed; Testing deploy night-gate 110/110 suites green at 03:00 Yangon; orphan cleanup dry-run (scanned 0, referencedInBodies 25, orphanCount 0); build provenance backend/frontend `9415bca`; SSE smoke passed.
- **Browser checks on Testing (:8030, build `628a164`/`9415bca`):** legacy banner + Save disabled + no PATCH before confirm, then confirmed autosave PATCH 200 (bodyJson created); draft autosave PATCH 200; simulated network failure -> "Autosave failed" + Retry -> PATCH 200 and saved; 409 conflict banner -> Reload latest loads server copy with no stale retry PATCH; Overwrite dialog -> confirm -> server updated and previous server version present in History snapshots; PUBLISHED page edit stays unsaved with no autosave/PATCH; table insert shows visible borders/controls and +Col/+Row updates grid 3x3 -> 4x4; photo selection shows Size/placement/caption controls, 50% + right float + caption visibly applied and saved/round-tripped (invalid width 33 rejected 400); new page opens without legacy banner.

## Goal

Replace the `document.execCommand` editor in the AMS User Manual with a Tiptap v3
editor. Keep the existing AMS architecture, security model, upload pipeline, RBAC
and reader unchanged. Preserve all content already stored in `bodyHtml`.

## Decisions made

1. Tiptap v3 (stable 2025-07-12). All `@tiptap/*` packages pinned to one exact 3.x version (no `^`, no v2/v3 mix). Verified version: 3.35.3 for all packages.
2. `bodyJson` (JSONB) is primary source of truth; `bodyHtml` is sanitized HTML cache.
3. Backend generates `bodyHtml` from validated `bodyJson` via `@tiptap/html/server` `generateHTML`, then `sanitizeHtml`. Client `bodyHtml` is never trusted.
4. Images stored by attachment ID only. No ticket URL, Base64 or public URL persisted.
5. Extend existing `ManualSection` / `ManualVersion` / `Attachment`. No new models.
6. `MANUAL_MANAGE` + JwtAuthGuard gate all writes. No new permission.
7. Optimistic locking via integer `lockVersion` + atomic `updateMany`. Mismatch -> HTTP 409.
8. Autosave debounced, flush on unmount, status UI, never silently discard.
9. HTML -> JSON migration is additive (nullable `bodyJson`), `bodyHtml` untouched, rollback documented.
10. Production never changed without approval; each phase built/tested on Testing (:8030) first.
11. **Autosave/version policy** (v2):
    - DRAFT: autosave ON. Autosave writes `bodyJson`/`bodyHtml`/`lockVersion` only. No version snapshot.
    - PUBLISHED: autosave OFF. Explicit Save only.
    - Snapshots created on: explicit Save, Publish, Restore, or autosave if > 10 minutes since last snapshot.
    - Audit log: one entry per explicit action; autosave aggregated per session.
12. **Save queue** (v2): one in-flight request at a time, latest-wins, use `lockVersion` from the response for the next send. No self-409. "Overwrite" = fetch latest `lockVersion`, show confirm dialog, resend, audit it, and snapshot the overwritten content first. No force-bypass flag. Retry with exponential backoff (1s, 2s, 4s) plus manual retry button, integrated into the queue (no separate request-sequence numbers).
13. **Phase 0 (ESM spike + shared extensions) comes before Phase A.** Result recorded below.
14. **Extension fixes** (v2): no separate link/underline packages (StarterKit v3 includes them); single Table package in v3 via `TableKit`; font/colour decision based on dry-run counts (few -> accept loss and strip; many -> add TextStyle + Color).
15. **Legacy content** (v2.1): batch convert via Phase C script (server-side). For pages where conversion failed (`bodyJson = null`), editor opens a one-time confirm flow: parse `bodyHtml` via Tiptap `setContent` once, show "Legacy content" banner, require explicit user confirm before the first save; the result still passes full server validation. No autosave until dirty AND confirmed.
16. **Strict JSON validation before generateHTML** (v2.1): node/mark/attribute allow-lists, max nesting depth 20, link href `https?://` only, image `attachmentId` must be a UUID and belong to this section (`manualSectionId`), 500,000 char limit plus Nest body-size limit, reject Base64 images from paste/drop. Unknown node TYPE or mark TYPE -> reject (400). Unknown ATTRIBUTE -> strip silently (avoids autosave 400 loops).
17. **Images** (v2): NodeView builds preview URL from `attachmentId` (drop `restoreStoredPaths` if feasible). Orphan attachments cleaned by nightly job, not deleted immediately (Undo must work).
18. **Rollback/restore edge cases** (v2.1):
    - Every write path that edits only `bodyHtml` must set `bodyJson = Prisma.DbNull`.
    - Restoring a pre-migration `ManualVersion` sets `bodyJson = null` and shows the legacy banner.
    - Re-read inside the transaction after `updateMany` to build snapshot/audit/409 payload.
    - **Restore path depends on the version's era.** Post-migration versions (`bodyJson` present): take `version.bodyJson` -> strict validate -> `generateHTML` -> `sanitizeHtml` -> save; re-verify attachment ownership (`manualSectionId`). Pre-migration versions (`bodyJson` null): use `version.bodyHtml` -> `sanitizeHtml` (re-check attachment ownership) -> save; `bodyJson = null` (legacy banner shown). Stored `bodyHtml` is never copied verbatim; it is always re-sanitized (and re-generated when JSON exists).
19. **Orphan cleanup** (v2.1): delete only attachments not referenced by the current `bodyJson` AND not referenced by ANY `ManualVersion.bodyJson` (restore must never show broken images). Retention 30 days. Nightly job design + dry-run mode.
20. **Migration script race** (v2.1): writes must be conditional `UPDATE ... WHERE body_json IS NULL AND body_html = <value read>`; script must be idempotent/re-runnable; it must run BEFORE Phase D (editor swap); document the Phase A-C gap and how edits made in that gap are handled (re-run script).
21. **Shared extensions** (v2.1): two copies (backend canonical) + CI fixture round-trip test. Replaces the `file:` shared package (not viable in Docker; see Phase 0).
22. **Reader `bySlug`** (v2.1): must NOT return `bodyJson` (published readers don't need it); only the manage endpoint returns it.

## Phase 0 — ESM spike (completed 2026-12-19)

### Pass/fail table (v2)

| # | Check | Result |
|---|-------|--------|
| 1 | `require("@tiptap/html/server")` resolves in Node 20 | PASS |
| 2 | Exports `generateHTML`, `generateJSON` | PASS |
| 3 | `nest build` (tsc) compiles with a type shim | PASS |
| 4 | `node dist/main.js` runs the compiled output | PASS |
| 5 | ts-node transpile-only test can call it | PASS |
| 6 | Runs inside Docker image (node:20-bookworm) | PASS |
| 7 | Round trip JSON -> HTML -> sanitizeHtml -> output correct | PASS |
| 8 | Myanmar Unicode preserved | PASS |
| 9 | Tables rendered | PASS |
| 10 | Links rendered | PASS |
| 11 | Image node with `attachmentId` emits `<img src="/api/attachments/<id>/download">` | PASS |
| 12 | sanitizeHtml strips injected script | PASS |
| 13 | generateJSON recovers `attachmentId` from src | PASS |

### Phase 0 (gap closure) — 2026-12-19 (v2.1)

| # | Item | Result | Evidence |
|---|------|--------|----------|
| 1 | Pinned version exists for all packages (3.35.3) | PASS | `npm view @tiptap/{html,core,starter-kit,extension-image,extension-table,react,pm} version` -> 3.35.3 for all (html printed 3.35.3) |
| 2 | JEST: works under project's real jest config | NOT VERIFIED | Project has NO jest (no jest in package.json, no jest binary, no jest config). Tests use ts-node/register/transpile-only via `test/run-all.js`. Verified under the real runner instead (PASS): `node -r ts-node/register/transpile-only spike.test.ts` -> "TEST_OK <p>myanmar</p>". If jest is added later, subpath resolution must be re-verified (ts-jest/swc). |
| 3 | DOCKER: actual Dockerfile (node:20-bookworm) | PASS | Built `ams-backend-tiptap-spike` from `/opt/admin/backend` (Dockerfile) with tiptap deps injected and `npm ci` -> `npm install`. Image built successfully. `node /spike/dockertest.js` inside image -> `<p>မြန်မာ</p>`. Note: real Phase B must keep `npm ci` and update `package-lock.json` (run `npm install` locally then commit lock). |
| 4 | TYPE SHIM drift CI test | PASS | `check-shim-drift.js` compares shim declared exports vs `Object.keys(require("@tiptap/html/server"))`; prints "SHIM OK - declared: generateHTML, generateJSON | real: generateHTML, generateJSON"; exit 0. |
| 5 | SHARED EXTENSIONS in Docker | NOT VIABLE (as proposed) | Backend Docker build context is the `backend/` dir; a `packages/` folder at repo root is outside the context, so `file:../packages/...` is unavailable to `npm ci`. Also TS source in a shared package cannot be `require()`d by the CommonJS backend without a build step. Decision: two copies (backend canonical) + CI fixture round-trip test (see "Shared extensions decision"). |
| 6a | Myanmar Unicode | PASS | verify-all.js #1 -> true |
| 6b | Tables with colspan/rowspan | PASS | verify-all.js #2 -> HTML contains `colspan="2"` and `rowspan="2"` |
| 6c | Links | PASS | verify-all.js #3 -> true |
| 6d | Image node with attachmentId | PASS | verify-all.js #4 -> true |
| 6e | Injected `<script>` stripped | PASS | verify-all.js #6 -> true |
| 6f | StarterKit v3 includes Link/Underline; no duplicate warning when used alone | PASS (docs + verified negative) | editor-dup-test.js: `StarterKit` + separate `Link` + `Underline` prints "Duplicate extension names found: ['link', 'underline']". Therefore we must NOT add separate link/underline packages. StarterKit alone has no warning (verified by not adding them). |

### Exact files/config changes needed (to be applied in Phase B, not now)

Backend `package.json` (exact versions, no `^`):
- Add `@tiptap/core`: `3.35.3`
- Add `@tiptap/html`: `3.35.3`
- Add `@tiptap/starter-kit`: `3.35.3`
- Add `@tiptap/extension-image`: `3.35.3`
- Add `@tiptap/extension-table`: `3.35.3`
- Do NOT add `@tiptap/extension-link` or `@tiptap/extension-underline` (StarterKit v3 includes them; adding causes duplicate warning).

Backend TypeScript resolution:
- Keep `tsconfig.json` as-is (`module: commonjs`, `moduleResolution: node`).
- Add `src/tiptap-html-server.d.ts` declaring `@tiptap/html/server` types (shim).
- Add CI check `check-shim-drift.js` (or .ts) to fail on drift.

Dockerfile: no change required. `npm ci` installs the new deps; Node 20 supports `require()` of the `.cjs` build. Update `package-lock.json` in the same commit.

Shared extensions structure (v2.1 decision — two copies):
- Backend canonical: `backend/src/manual/tiptap-extensions.ts` (or `.js`).
- Frontend copy: `frontend/src/lib/tiptap-extensions.ts`.
- CI test (two parts):
  - Backend: fixture JSON -> `generateHTML` -> compare to golden HTML file.
  - Frontend: load fixture JSON into the editor -> `editor.getJSON()` -> deep-equal to input JSON (proves the editor does not drop nodes/attributes). Do NOT compare HTML (attribute order may differ and cause flaky tests).
  - If the frontend has no vitest/jsdom, replace the frontend part with a manual checklist on Testing (:8030).
  - Drift check: extract node name + mark name + attribute list from both copies, hash and compare. Fail on mismatch.
- Do NOT use `file:../packages/...` (not viable in Docker).

### Link configuration (confirmed)

StarterKit v3 includes Link and Underline. Configure Link with:
- `protocols: ['https', 'http']`
- `validate: (url) => /^https?:\/\//i.test(url)`
No separate `@tiptap/extension-link` or `@tiptap/extension-underline` packages.

## Scope

In scope:
- Tiptap v3 editor in `ManualEditor` (frontend).
- Tailwind custom toolbar.
- Autosave + save status + conflict handling.
- Backend JSON validation + HTML generation + sanitize + transaction.
- DB migration: `bodyJson Json?` + `lockVersion Int @default(0)`.
- One-time HTML -> JSON migration script (staging first).

Out of scope:
- Collaborative editing (Yjs).
- New UI framework.
- New storage backend.
- Changes to reader layout.

## Architecture

### Storage
- `ManualSection.bodyJson` — primary (Tiptap JSON, JSONB, nullable).
- `ManualSection.bodyHtml` — sanitized HTML cache (existing reader).
- `ManualSection.lockVersion` — integer, default 0.
- `ManualVersion.bodyJson` + `bodyHtml` — version snapshot.

### Backend flow (update)
1. Receive `{ titleEn?, titleMm?, bodyJson?, status?, keywords?, expectedLockVersion }`.
2. Strict validate `bodyJson` (section "Strict JSON validation").
3. Generate HTML via `@tiptap/html/server` `generateHTML(bodyJson, extensions)`.
4. Sanitize with existing `sanitizeHtml` (manual options: images, fonts, colors, fontSizes, tables on; attachmentIds = this page's attachments).
5. Atomic update: `updateMany where slug + lockVersion = expected`. If count 0 -> 409.
6. Re-read the row inside the transaction.
7. On success, increment `lockVersion`, write audit log (explicit actions only), create version snapshot (per policy).
8. All writes in one Prisma transaction.

### Frontend flow (editor)
1. Load section via `GET /api/manual/manage/sections/:slug` (returns bodyJson + bodyHtml). (v2.1) Only the manage endpoint returns bodyJson.
2. If bodyJson present, load into Tiptap. Else (legacy) show "Legacy content" banner; do not autosave until dirty and confirmed.
3. Edit in Tiptap. Image insert uses existing screenshot upload route; store `attachmentId` in node.
4. Autosave debounced 1.5s for DRAFT only. Send bodyJson + expectedLockVersion.
5. Show status: idle / saving / saved / error / conflict.
6. On 409: keep content, show banner, offer reload or overwrite.

### Reader flow (unchanged)
1. `GET /api/manual/sections/:slug` returns bodyHtml (sanitized cache). (v2.1) Does NOT return bodyJson.
2. `ManualBody` renders HTML and mints fresh tickets for images.

## Image attachment lifecycle

1. Upload: editor calls `POST /api/manual/manage/sections/:slug/screenshot`. Multer (5 MB, MIME sniffing) stores file. Attachment row gets `manualSectionId`. Response returns `{ id }`.
2. JSON storage: Tiptap image node stores `{ type: "image", attrs: { attachmentId: "<uuid>", alt } }`. No URL, no ticket, no Base64.
3. Shared extension `AttachmentImage`: `renderHTML` emits `<img src="/api/attachments/<id>/download" />`.
4. Reader retrieval: backend `generateHTML` emits bare attachment path; `sanitizeHtml` keeps only attachment srcs belonging to this page.
5. Fresh ticket: `ManualBody` blanks src, calls `POST /auth/media-ticket`, sets src to ticket URL (existing `mintReaderUrl`).
6. Editor preview: NodeView builds preview URL from `attachmentId` (drop `restoreStoredPaths` if feasible); `mintPreviewUrl` for display.
7. Orphan attachments cleaned by nightly job (30 days, only if unreferenced), not deleted immediately (Undo must work).

No ticket URL persisted. No permanent public URL exposed.

## JSON / HTML synchronization

- Source of truth: `bodyJson`.
- Client sends `bodyJson` + `expectedLockVersion`. Client may send `bodyHtml` but backend ignores it.
- Backend validates `bodyJson`, generates HTML, sanitizes, stores both in one transaction.
- Version snapshot stores both `bodyJson` and `bodyHtml`.
- Validation rejects unknown node types, invalid structure, oversized payloads.

## Atomic optimistic locking

- Client submits `expectedLockVersion` with every update.
- Backend: `prisma.manualSection.updateMany({ where: { slug, lockVersion: expected }, data: { ..., lockVersion: { increment: 1 } } })`.
- If `count === 0`: return HTTP 409 with current `lockVersion` and latest `bodyJson`/`bodyHtml` (re-read inside transaction).
- No overwrite of another user's changes.
- Version restore also increments `lockVersion`.
- Save queue: one in-flight request at a time, latest-wins, use `lockVersion` from response for next send. No self-409.
- "Overwrite": fetch latest `lockVersion`, confirm dialog, resend, audit it, snapshot overwritten content first. No force-bypass flag.
- Retry with exponential backoff (1s, 2s, 4s) plus manual retry button, integrated into the queue.
- Frontend on 409: keep unsaved content (do not discard); show conflict banner; offer "Reload latest" or "Overwrite". Never silently drop content.

## Strict JSON validation (before generateHTML) (v2.1)

- Node allow-list: doc, paragraph, heading (1-6), text, hardBreak, bulletList, orderedList, listItem, blockquote, codeBlock, horizontalRule, table, tableRow, tableHeader, tableCell, image. (figure/figcaption removed — no extension.)
- Mark allow-list: bold, italic, underline, strike, code, link, textStyle (if font/colour enabled).
- Attribute allow-list per node/mark:
  - heading: level
  - orderedList: start
  - codeBlock: language
  - link: href, target, rel
  - image: attachmentId, alt
  - tableCell/tableHeader: colspan, rowspan, colwidth
  - (No alignment/style attributes are stored in JSON. StarterKit has no text-align. Alignment and style are produced only by the sanitizer from generated HTML; they are not part of the JSON allow-list.)
- Max nesting depth: 20.
- Link href: must match `^https?://` (SAFE_HREF). Reject others.
- Image attachmentId: must be UUID; backend verifies `attachment.manualSectionId === section.id`.
- Serialized size: max 500,000 chars.
- Nest body-size limit also enforced.
- Reject Base64 images from paste/drop (no `data:` src; only attachmentId).
- **Unknown node TYPE or mark TYPE -> reject (400).**
- **Unknown ATTRIBUTE -> strip silently** (avoids autosave 400 loops).

## Legacy content handling (v2.1)

- A section with `bodyJson === null` is "legacy".
- Batch convert via Phase C script (server-side). `bodyHtml` untouched.
- For pages where conversion failed (`bodyJson = null`): editor opens a one-time confirm flow:
  - Parse `bodyHtml` via Tiptap `setContent` once.
  - Show "Legacy content" banner.
  - Require explicit user confirm before the first save.
  - Result still passes full server validation.
- No autosave until dirty AND confirmed.
- Restoring a pre-migration `ManualVersion` sets `bodyJson = null` and shows the legacy banner.

## Existing HTML migration and rollback

### Migration dry-run (read-only) (v2)
Dry-run script design (read-only, writes nothing to DB):
1. Connect read-only (or transaction with ROLLBACK).
2. For each `ManualSection`:
   - Count font/colour/style attributes.
   - Count nested tables.
   - Count unsupported elements.
   - Record text extraction before conversion.
   - Run `generateJSON(bodyHtml, extensions)` in memory.
   - Extract text from resulting JSON.
   - Compare text before/after (flag loss > threshold).
3. Output a report (JSON + Markdown).
4. Write nothing to DB.

Decision rule: font/colour usage low -> strip; high -> add TextStyle + Color.

### Migration script race (v2.1)
- Writes must be conditional: `UPDATE manual_sections SET body_json = $1 WHERE slug = $2 AND body_json IS NULL AND body_html = $3` (value read).
- Script must be idempotent/re-runnable.
- Must run BEFORE Phase D (editor swap).
- Phase A-C gap: edits made via the old editor in that gap are handled by re-running the script (idempotent; skips already-converted rows).

### Migration execution (later, with approval)
- One-time script using `@tiptap/html/server` `generateJSON(html, extensions)`.
- Run on DB backup / staging first.
- Write `bodyJson` only. Leave `bodyHtml` untouched.
- If conversion fails or loses content, set `bodyJson = null` and keep `bodyHtml`.

### Rollback
- Option 1: restore DB from backup taken before migration.
- Option 2: `UPDATE manual_sections SET body_json = NULL` (use `Prisma.DbNull` in code). Reader keeps using bodyHtml.
- `ManualVersion` retains prior snapshots for restore.
- Migration is additive (nullable column), so rollback never breaks the reader.

### Restore (v2.1)
- Do NOT copy stored `bodyHtml`.
- Restore path = take `version.bodyJson` -> strict validate -> `generateHTML` -> `sanitizeHtml` -> save.
- Re-verify attachment ownership (`manualSectionId`).
- Pre-migration versions (`bodyJson` null) -> `bodyJson = null` + legacy banner.
- Every restore increments `lockVersion`.

## Orphan cleanup (v2.1)

- Delete only attachments not referenced by the current `bodyJson` AND not referenced by ANY `ManualVersion.bodyJson`.
- Retention: 30 days (only if unreferenced by sections and versions).
- Nightly job design + dry-run mode (report what would be deleted; delete nothing in dry-run).
- Restore must never show broken images (hence the cross-check against all versions).

## Tiptap version recommendation

- Use **Tiptap v3** (stable since 2025-07-12). Pin all packages to one 3.x release (verified: 3.35.3).
- React 18: `@tiptap/react` v3 peer deps support React 17/18/19.
- TypeScript 5.5: supported.
- Frontend packages: `@tiptap/react`, `@tiptap/pm`, `@tiptap/starter-kit`, `@tiptap/extension-image`, `@tiptap/extension-table`.
- Backend packages: `@tiptap/html`, `@tiptap/core`, `@tiptap/starter-kit`, `@tiptap/extension-image`, `@tiptap/extension-table`.
- Breaking changes vs v2: lists/tables moved to combined packages; UndoRedo in `@tiptap/extensions`; TextStyleKit; Placeholder `considerAnyAsEmpty` removed; UMD builds removed; Floating UI peer dep for menus.
- Do not mix v2 and v3 packages.
- StarterKit v3 includes Link and Underline. No separate link/underline packages (verified: adding them causes duplicate warning).
- Table uses `TableKit` (single combined package) in v3.

## Autosave reliability (v2.1)

- Debounce 1.5s after last change.
- Never save during IME composition; wait for `compositionend`.
- Flush pending save on unmount and `beforeunload`.
- Status UI: idle / saving / saved / error / conflict.
- Save queue: one in-flight request at a time, latest-wins, use `lockVersion` from response for next send. No self-409.
- Retry with exponential backoff (1s, 2s, 4s) plus manual retry button, integrated into the queue.
- On 409: keep content, show banner, offer reload or overwrite.
- Never silently discard unsaved content.
- DRAFT only; PUBLISHED requires explicit Save.
- No autosave until dirty and confirmed (legacy pages).
- Snapshot policy prevents exhausting the 50-version cap.
- (v2.1) "Request sequence numbers" removed; the save queue (latest-wins by lockVersion) replaces it.

## Required Prisma schema changes

```
model ManualSection {
  ...
  bodyHtml     String   @db.Text
  bodyJson     Json?                    // new
  lockVersion  Int      @default(0)     // new
  ...
}

model ManualVersion {
  ...
  bodyHtml     String   @db.Text
  bodyJson     Json?                    // new
  ...
}
```

Migration: `ALTER TABLE manual_sections ADD COLUMN body_json jsonb, ADD COLUMN lock_version int NOT NULL DEFAULT 0;` and equivalent for `manual_versions`. Additive and nullable; backward compatible. No migrate reset, no DROP.

## Required API changes

- `UpdateSectionDto`: add `bodyJson?: object` (validated) and `expectedLockVersion?: number`.
- Update endpoint: validate -> generateHTML -> sanitize -> atomic update (transaction) -> 409 on conflict.
- Reader `bySlug`: return `bodyHtml` only (existing). (v2.1) Does NOT return bodyJson.
- Editor `findForEdit` (manage endpoint): return both `bodyJson` and `bodyHtml`.
- Screenshot upload and media ticket endpoints: reuse as-is.

## Security and testing checklist

- [x] Tiptap JSON validation rejects unknown node types.
- [x] `javascript:` URLs blocked (existing SAFE_HREF).
- [x] Image src persisted as bare attachment path only.
- [x] Generated HTML sanitized by existing `sanitizeHtml`.
- [x] Attachment ownership (`manualSectionId`) verified.
- [ ] Draft content not readable by non-managers (existing guards; not re-tested in this pass).
- [x] 409 conflict test (concurrent save) — unit + browser verified.
- [ ] XSS tests (script/iframe/img onerror) — not run as a dedicated suite.
- [ ] Migration fidelity test (text extraction compare) — dry-run report supports compare; full automated check still open.
- [x] Autosave tests (debounce, flush, conflict) — unit + browser verified.
- [ ] Version restore increments lockVersion — code does increment; not re-verified in this pass.
- [x] Autosave does not exhaust the 50-version cap (10-minute snapshot throttle + retention tests).
- [x] No self-409 under save queue — browser repeated autosaves PATCH 200 with fresh lockVersion.
- [x] Opening a legacy page does not overwrite it — browser verified no PATCH before confirm.
- [ ] Myanmar Unicode + IME composition survives debounce — not browser-verified in this pass.
- [x] Orphan cleanup dry-run reports correctly.
- [ ] Restore re-verifies attachment ownership — restore uses strict validation; dedicated test still open.

## Implementation phases

0. Phase 0 — ESM spike + shared extensions (DONE 2026-12-19, PASS; gaps closed 2026-12-19).
1. Phase A — DB migration (bodyJson + lockVersion), additive only. **DONE on Testing.**
2. Phase B — Backend validation, HTML generation, sanitize, transaction, 409. **DONE on Testing.**
3. Phase C — HTML -> JSON migration script (dry-run first, then staging, backup). **Script + dry-run report DONE; production migration OPEN.**
4. Phase D — Frontend Tiptap v3 install + editor swap + Tailwind toolbar. **DONE on Testing (including table/image controls).**
5. Phase E — Autosave + status + conflict handling + image insert. **DONE on Testing (save queue/retry/conflict/legacy/image layout controls).**
6. Phase F — Reader TOC auto-generation (optional) + image ticket (existing). **Image ticket existing; optional TOC OPEN.**
7. Phase G — Tests (security, migration, autosave, conflict, extra list above). **Backend/manual tests + Testing browser checks DONE; remaining automated gaps listed below.**

Each phase built and tested on Testing (:8030) before the next. Production only after approval.

## Open items (still open after 2026-12-19)

1. **Production deploy approval:** Testing is green; production (:80) has not been changed. Deploy + production verification are still pending.
2. **Phase C production migration:** migration script and dry-run report exist, but the actual batch `bodyHtml -> bodyJson` migration on production data has not run. Back up first, review dry-run counts, then run idempotently.
3. **Font/colour decision:** `textStyle` is rejected with 400 and old font/colour markup is stripped by design; production dry-run counts are still needed to decide whether v2_2 adds TextStyle/Color/font support.
4. **Pre-migration version restore path:** restoring a version whose `bodyJson` is null (sanitize old `bodyHtml`, keep legacy flag) is implemented but was not exercised end-to-end in the browser.
5. **Phase F reader TOC auto-generation** remains optional/unimplemented.
6. **Automated frontend/XSS coverage:** no jsdom/vitest runner; dedicated XSS suite (script/iframe/img onerror), Myanmar IME composition browser check, and a dedicated restore-ownership test remain open.
7. **Editor extras not implemented in v2_1:** image paste/drop upload (file picker button only), table row-height resize (column width drag exists), and advanced v2_2 NodeView refinements.

## Unresolved risks

1. Module resolution: handled via type shim (see Phase 0). Must keep shim in sync with package versions (CI check).
2. Migration fidelity: complex existing HTML may lose structure. `bodyHtml` preserved so reader unaffected.
3. Bundle size increase (~150 KB gzipped) from Tiptap.
4. Concurrent editing rare but handled (409 + conflict UI).
5. Shared package not viable in Docker; two copies risk drift (mitigated by CI fixture test + hash drift check).
6. Node 20 reaches EOL in April 2026. Not a blocker for this migration. Plan a separate effort to upgrade to Node 22 LTS after migration; the spike uses `require()` of the `.cjs` build, which should work on Node 22, but re-test.

## Final statement (v2.1)

The design is ready for implementation. No major architectural change required.
The existing AMS stack (React 18, NestJS 10, Prisma 5, PostgreSQL 16, Multer,
JWT, RBAC, Tailwind) is reused. The Tiptap editor runs in the frontend; HTML
generation and validation run in the backend. The DB change is two additive
nullable/defaulted columns. Existing sanitizer, audit, version history,
permission and upload infrastructure are reused. Phase 0 spike passed (including
Docker build and duplicate-extension verification).

Implementation is complete and verified on Testing (:8030); production deployment and the Phase C production migration await approval.

## Decisions on the 5 open questions (v2.1)

1. Font/colour: decided by dry-run counts (not before the Phase C dry-run report exists).
2. Shared extensions: two copies (backend canonical) + CI fixture round-trip test.
3. Debounce 1.5s; never save during IME composition, wait for `compositionend`.
4. Legacy conversion: batch script + explicit confirm for failures (no silent auto-convert on first edit).
5. Orphan retention: 30 days, only if unreferenced by sections and versions.

## Decisions recorded (all 3 answered) (v2.1)

1. Debounce interval: 1.5s confirmed. `compositionend` rule is critical for Myanmar IME.
2. Orphan cleanup retention: 30 days confirmed. Also protects uploads not yet saved.
3. CI fixture round-trip test: both sides. Backend compares generated HTML to golden file. Frontend compares `editor.getJSON()` to input JSON (no HTML comparison, to avoid flaky attribute-order diffs). If no vitest/jsdom, use Testing (:8030) manual checklist.
4. Drift check: extract node/mark name + attribute list from both copies, hash and compare.
