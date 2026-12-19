# AMS User Manual — Tiptap Editor Migration Plan (v2)

## 0. Status

- Phase 0 (ESM spike) completed on 2026-12-19. Result: PASS. See section "Phase 0".
- No feature implementation started. No DB migration run. No production touched.
- Awaiting approval before Phase A.

## Goal

Replace the `document.execCommand` editor in the AMS User Manual with a Tiptap v3
editor. Keep the existing AMS architecture, security model, upload pipeline, RBAC
and reader unchanged. Preserve all content already stored in `bodyHtml`.

## Decisions made

1. Tiptap v3 (stable 2025-07-12). All `@tiptap/*` packages pinned to one exact 3.x version (no `^`, no v2/v3 mix). Spike used 3.35.3.
2. `bodyJson` (JSONB) is primary source of truth; `bodyHtml` is sanitized HTML cache.
3. Backend generates `bodyHtml` from validated `bodyJson` via `@tiptap/html/server` `generateHTML`, then `sanitizeHtml`. Client `bodyHtml` is never trusted.
4. Images stored by attachment ID only. No ticket URL, Base64 or public URL persisted.
5. Extend existing `ManualSection` / `ManualVersion` / `Attachment`. No new models.
6. `MANUAL_MANAGE` + JwtAuthGuard gate all writes. No new permission.
7. Optimistic locking via integer `lockVersion` + atomic `updateMany`. Mismatch -> HTTP 409.
8. Autosave debounced, flush on unmount, status UI, never silently discard.
9. HTML -> JSON migration is additive (nullable `bodyJson`), `bodyHtml` untouched, rollback documented.
10. Production never changed without approval; each phase built/tested on Testing (:8030) first.
11. **Autosave/version policy** (new):
    - DRAFT: autosave ON. Autosave writes `bodyJson`/`bodyHtml`/`lockVersion` only. No version snapshot.
    - PUBLISHED: autosave OFF. Explicit Save only.
    - Snapshots created on: explicit Save, Publish, Restore, or autosave if > 10 minutes since last snapshot.
    - Audit log: one entry per explicit action; autosave aggregated per session (not one entry per keystroke).
12. **Save queue** (new): one in-flight request at a time, latest-wins, use `lockVersion` from the response for the next send. No self-409. "Overwrite" = fetch latest `lockVersion`, show confirm dialog, resend, audit it, and snapshot the overwritten content first. No force-bypass flag.
13. **Phase 0 (ESM spike + shared extensions) comes before Phase A.** Result recorded below.
14. **Extension fixes** (new): no separate link/underline packages (StarterKit v3 includes them); single Table package in v3 via `TableKit`; font/colour decision based on dry-run counts (few -> accept loss and strip; many -> add TextStyle + Color).
15. **Legacy content** (new): no autosave until the user edits (dirty flag). Show "Legacy content" banner with confirm. Conversion happens server-side via the Phase C script. Remove client-side fallback if possible.
16. **Strict JSON validation before generateHTML** (new): node/mark/attribute allow-lists, max nesting depth 20, link href `https?://` only, image `attachmentId` must be a UUID and belong to this section (`manualSectionId`), 500,000 char limit plus Nest body-size limit, reject Base64 images from paste/drop.
17. **Images** (new): NodeView builds preview URL from `attachmentId` (drop `restoreStoredPaths` if feasible). Orphan attachments cleaned by a nightly job, not deleted immediately in the editor (Undo must work).
18. **Rollback/restore edge cases** (new): every write path that edits only `bodyHtml` must set `bodyJson = Prisma.DbNull`. Restoring a pre-migration `ManualVersion` sets `bodyJson = null` and shows the legacy banner. Re-read inside the transaction after `updateMany` to build snapshot/audit/409 payload.
19. **Extra Phase G tests** (new): autosave does not exhaust the 50-version cap; no self-409; opening a legacy page does not overwrite it; Myanmar Unicode + IME composition survives debounce.

## Phase 0 — ESM spike (completed 2026-12-19)

### Pass/fail table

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

### Exact files/config changes needed (to be applied in Phase B, not now)

Backend `package.json` (exact versions, no `^`):
- Add `@tiptap/core`: `3.35.3`
- Add `@tiptap/html`: `3.35.3`
- Add `@tiptap/starter-kit`: `3.35.3`
- Add `@tiptap/extension-image`: `3.35.3`
- Add `@tiptap/extension-table`: `3.35.3`
- Do NOT add `@tiptap/extension-link` or `@tiptap/extension-underline` (StarterKit v3 includes them).

Backend TypeScript resolution:
- Keep `tsconfig.json` as-is (`module: commonjs`, `moduleResolution: node`).
- Add `src/tiptap-html-server.d.ts` declaring `@tiptap/html/server` types (shim). This avoids changing module resolution and keeps the existing NestJS build working.
- Alternative (higher risk): switch tsconfig to `module: Node16` + `moduleResolution: Node16`. Not recommended now because relative imports without extensions would break.

Dockerfile: no change required. `npm ci` installs the new deps; Node 20 supports `require()` of the `.cjs` build.

Shared extensions structure (proposed):
- Create `packages/ams-tiptap-extensions/` at repo root with `package.json` name `@ams/tiptap-extensions`.
- Single file `extensions.ts` exports `createExtensions()` returning the extension array: `StarterKit` (with Link configured: `protocols: ['https', 'http']`, `validate` for https/http only), `TableKit`, and the custom `AttachmentImage` extension (attachmentId attribute, renderHTML emits bare path, parseHTML recovers id).
- Backend imports: `import { createExtensions } from "@ams/tiptap-extensions";`
- Frontend imports: `import { createExtensions } from "@ams/tiptap-extensions";`
- Wire both `package.json` files to `"@ams/tiptap-extensions": "file:../packages/ams-tiptap-extensions"`.
- If a build step is undesirable, fall back to two copies kept in sync, with the backend copy as canonical and a CI check that they match.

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
1. Load section via `GET /api/manual/manage/sections/:slug` (returns bodyJson + bodyHtml).
2. If bodyJson present, load into Tiptap. Else (legacy) show "Legacy content" banner; do not autosave until dirty.
3. Edit in Tiptap. Image insert uses existing screenshot upload route; store `attachmentId` in node.
4. Autosave debounced 1.5s for DRAFT only. Send bodyJson + expectedLockVersion. Strip nothing (no ticketed URLs persisted).
5. Show status: idle / saving / saved / error / conflict.
6. On 409: keep content, show banner, offer reload or overwrite.

### Reader flow (unchanged)
1. `GET /api/manual/sections/:slug` returns bodyHtml (sanitized cache).
2. `ManualBody` renders HTML and mints fresh tickets for images.

## Image attachment lifecycle

1. Upload: editor calls `POST /api/manual/manage/sections/:slug/screenshot`. Multer (5 MB, MIME sniffing) stores file. Attachment row gets `manualSectionId`. Response returns `{ id }`.
2. JSON storage: Tiptap image node stores `{ type: "image", attrs: { attachmentId: "<uuid>", alt } }`. No URL, no ticket, no Base64.
3. Shared extension `AttachmentImage`: `renderHTML` emits `<img src="/api/attachments/<id>/download" />`.
4. Reader retrieval: backend `generateHTML` emits bare attachment path; `sanitizeHtml` keeps only attachment srcs belonging to this page.
5. Fresh ticket: `ManualBody` blanks src, calls `POST /auth/media-ticket`, sets src to ticket URL (existing `mintReaderUrl`).
6. Editor preview: NodeView builds preview URL from `attachmentId` (drop `restoreStoredPaths` if feasible); `mintPreviewUrl` for display.
7. Orphan attachments cleaned by nightly job, not deleted immediately (Undo must work).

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
- Frontend on 409: keep unsaved content (do not discard); show conflict banner; offer "Reload latest" or "Overwrite". Never silently drop content.

## Strict JSON validation (before generateHTML)

- Node allow-list: doc, paragraph, heading (1-6), text, hardBreak, bulletList, orderedList, listItem, blockquote, codeBlock, horizontalRule, table, tableRow, tableHeader, tableCell, image, figure, figcaption.
- Mark allow-list: bold, italic, underline, strike, code, link, textStyle (if font/colour enabled).
- Attribute allow-list per node/mark (e.g., heading.level, link.href/target/rel, image.attachmentId/alt, table cell colwidth).
- Max nesting depth: 20.
- Link href: must match `^https?://` (SAFE_HREF). Reject others.
- Image attachmentId: must be UUID; backend verifies `attachment.manualSectionId === section.id`.
- Serialized size: max 500,000 chars.
- Nest body-size limit also enforced.
- Reject Base64 images from paste/drop (no `data:` src; only attachmentId).
- Unknown node/mark/attribute -> reject request (400).

## Legacy content handling

- A section with `bodyJson === null` is "legacy".
- Editor shows "Legacy content" banner; conversion happens server-side via Phase C script (bodyHtml -> bodyJson), bodyHtml untouched.
- No autosave until dirty flag set.
- Restoring a pre-migration `ManualVersion` sets `bodyJson = null` and shows the legacy banner.
- Remove client-side HTML->JSON fallback if possible.

## Existing HTML migration and rollback

### Migration (Phase C, read-only design first)
Dry-run script design (read-only, writes nothing to DB):
1. Connect read-only (or transaction with ROLLBACK).
2. For each `ManualSection`:
   - Count font/colour/style attributes (manualFont, manualColor, fontSize usage).
   - Count nested tables (tables inside tables).
   - Count unsupported elements (anything not in the allow-list / not handled by the sanitizer).
   - Record text extraction (strip tags) before conversion.
   - Run `generateJSON(bodyHtml, extensions)` in memory.
   - Extract text from resulting JSON.
   - Compare text before/after (diff; flag loss > threshold, e.g. 5% or any heading/list loss).
3. Output a report (JSON + Markdown): per-section counts, fidelity score, unsupported element list, recommended font/colour decision.
4. Write nothing to DB. No migration executed.

Decision rule from dry-run:
- If font/colour usage is low -> strip (accept loss), do not add TextStyle + Color.
- If high -> add TextStyle + Color extensions (both frontend and backend).

### Migration execution (later, with approval)
- One-time script using `@tiptap/html/server` `generateJSON(html, extensions)`.
- Run on DB backup / staging first. Compare text extraction before/after.
- Write `bodyJson` only. Leave `bodyHtml` untouched.
- If conversion fails or loses content, set `bodyJson = null` and keep `bodyHtml`.
- Document unsupported HTML elements found during dry run.

### Rollback
- Option 1: restore DB from backup taken before migration.
- Option 2: `UPDATE manual_sections SET body_json = NULL` (reader keeps using bodyHtml). Use `Prisma.DbNull` in code.
- `ManualVersion` retains prior snapshots for restore.
- Migration is additive (nullable column), so rollback never breaks the reader.

### Restore edge cases
- Every write path that edits only `bodyHtml` must set `bodyJson = Prisma.DbNull`.
- Restoring a pre-migration `ManualVersion` sets `bodyJson = null` and shows the legacy banner.
- Re-read inside the transaction after `updateMany` to build snapshot/audit/409 payload.

## Tiptap version recommendation

- Use **Tiptap v3** (stable since 2025-07-12). Pin all packages to one 3.x release (spike: 3.35.3).
- React 18: `@tiptap/react` v3 peer deps support React 17/18/19.
- TypeScript 5.5: supported.
- Frontend packages: `@tiptap/react`, `@tiptap/pm`, `@tiptap/starter-kit`, `@tiptap/extension-image`, `@tiptap/extension-table`.
- Backend packages: `@tiptap/html`, `@tiptap/core`, `@tiptap/starter-kit`, `@tiptap/extension-image`, `@tiptap/extension-table`.
- Breaking changes vs v2: lists/tables moved to combined packages; UndoRedo in `@tiptap/extensions`; TextStyleKit; Placeholder `considerAnyAsEmpty` removed; UMD builds removed; Floating UI peer dep for menus.
- Do not mix v2 and v3 packages.
- StarterKit v3 includes Link and Underline. No separate link/underline packages.
- Table uses `TableKit` (single combined package) in v3.

## Autosave reliability

- Debounce 1.5s after last change.
- Request sequence numbers to ignore out-of-order responses.
- Flush pending save on unmount and `beforeunload`.
- Status UI: idle / saving / saved / error / conflict.
- Retry with exponential backoff (1s, 2s, 4s) plus manual retry button.
- On 409: keep content, show banner, offer reload or overwrite.
- Never silently discard unsaved content.
- DRAFT only; PUBLISHED requires explicit Save.
- No autosave until dirty (legacy pages).
- Snapshot policy prevents exhausting the 50-version cap.
- Myanmar Unicode + IME composition must survive debounce (do not save mid-composition; wait for compositionend).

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
- Reader `bySlug`: return `bodyHtml` (existing) plus optional `bodyJson`.
- Editor `findForEdit`: return both `bodyJson` and `bodyHtml`.
- Screenshot upload and media ticket endpoints: reuse as-is.

## Security and testing checklist

- [ ] Tiptap JSON validation rejects unknown node types.
- [ ] `javascript:` URLs blocked (existing SAFE_HREF).
- [ ] Image src persisted as bare attachment path only.
- [ ] Generated HTML sanitized by existing `sanitizeHtml`.
- [ ] Attachment ownership (`manualSectionId`) verified.
- [ ] Draft content not readable by non-managers.
- [ ] 409 conflict test (concurrent save).
- [ ] XSS tests (script/iframe/img onerror).
- [ ] Migration fidelity test (text extraction compare).
- [ ] Autosave tests (debounce, flush, conflict).
- [ ] Version restore increments lockVersion.
- [ ] Autosave does not exhaust the 50-version cap.
- [ ] No self-409 under save queue.
- [ ] Opening a legacy page does not overwrite it.
- [ ] Myanmar Unicode + IME composition survives debounce.

## Implementation phases

0. Phase 0 — ESM spike + shared extensions (DONE 2026-12-19, PASS).
1. Phase A — DB migration (bodyJson + lockVersion), additive only.
2. Phase B — Backend validation, HTML generation, sanitize, transaction, 409.
3. Phase C — HTML -> JSON migration script (dry-run first, then staging, backup).
4. Phase D — Frontend Tiptap v3 install + editor swap + Tailwind toolbar.
5. Phase E — Autosave + status + conflict handling + image insert.
6. Phase F — Reader TOC auto-generation (optional) + image ticket (existing).
7. Phase G — Tests (security, migration, autosave, conflict, extra list above).

Each phase built and tested on Testing (:8030) before the next. Production only after approval.

## Unresolved risks

1. Module resolution: handled via type shim (see Phase 0). Must keep shim in sync with package versions.
2. Migration fidelity: complex existing HTML may lose structure. `bodyHtml` preserved so reader unaffected.
3. Bundle size increase (~150 KB gzipped) from Tiptap.
4. Concurrent editing rare but handled (409 + conflict UI).
5. Shared package wiring across two npm projects needs a build step or file: dependency.

## Final statement

The design is ready for implementation. No major architectural change required.
The existing AMS stack (React 18, NestJS 10, Prisma 5, PostgreSQL 16, Multer,
JWT, RBAC, Tailwind) is reused. Tiptap v3 is frontend-only. The DB change is two
additive nullable/defaulted columns. Existing sanitizer, audit, version history,
permission and upload infrastructure are reused. Phase 0 spike passed.

Awaiting approval before implementation begins.

## Questions needing your decision

1. Font/colour policy: should the dry-run decide, or do you want TextStyle + Color always added (safer for fidelity, larger bundle)?
2. Shared extensions: shared package (`packages/ams-tiptap-extensions`) or two synced copies (simpler, risk of drift)?
3. Autosave debounce interval: 1.5s acceptable, or prefer 2s/3s?
4. Legacy banner: auto-convert on first edit (server-side) or require an explicit "Convert" button?
5. Orphan attachment cleanup: nightly job retention (e.g. 7 days) or keep forever?
