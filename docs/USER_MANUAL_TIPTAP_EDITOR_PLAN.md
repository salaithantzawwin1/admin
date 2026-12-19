# AMS User Manual — Tiptap Editor Migration Plan

## Goal

Replace the current `document.execCommand` rich-text editor in the User Manual
with a Tiptap v3 editor, while keeping the existing AMS architecture, security
model, upload pipeline, RBAC and reader unchanged. The manual content already
stored in `bodyHtml` must be preserved and readable throughout.

## Decisions made

1. Tiptap v3 (stable, released 2025-07-12) is the chosen major version. All
   Tiptap packages are pinned to the same 3.x release. No v2/v3 mixing.
2. `bodyJson` (Tiptap JSON in PostgreSQL JSONB) becomes the primary source of
   truth. `bodyHtml` becomes a sanitized HTML cache for the existing reader.
3. The backend generates `bodyHtml` from validated `bodyJson` using
   `@tiptap/html/server` `generateHTML`, then runs the existing `sanitizeHtml`.
   Client-supplied `bodyHtml` is never trusted.
4. Images are stored by attachment ID only. No ticket URL, no Base64, no
   permanent public URL is ever persisted in `bodyJson`, `bodyHtml` or
   `ManualVersion`.
5. Existing `ManualSection`, `ManualVersion` and `Attachment` models are
   extended. No duplicate models are created.
6. `MANUAL_MANAGE` permission and the existing JwtAuthGuard gate all writes.
   No new permission is required.
7. Optimistic locking uses an integer `lockVersion` with an atomic
   `updateMany` conditional update. A mismatch returns HTTP 409.
8. Autosave is debounced, flushes on unmount, shows status, and never
   silently discards content.
9. Existing HTML content is migrated with a one-time script that keeps
   `bodyHtml` untouched and writes `bodyJson` only. Rollback is documented.
10. Production is never changed without explicit approval. Each phase is built
    and tested on Testing (:8030) first.

## Scope

In scope:
- Tiptap v3 editor in `ManualEditor` (frontend).
- Tailwind custom toolbar (bold, italic, underline, headings, lists,
  blockquote, table, link, image).
- Autosave + save status + conflict handling.
- Backend JSON validation + HTML generation + sanitize + transaction.
- DB migration: `bodyJson Json?` + `lockVersion Int @default(0)`.
- One-time HTML -> JSON migration script (staging first).

Out of scope:
- Collaborative editing (Yjs) — not required.
- New UI framework — none.
- New storage backend — reuse PostgreSQL.
- Changes to the reader layout — reuse `Manual.tsx` + `ManualBody`.

## Architecture

### Storage
- `ManualSection.bodyJson` — primary (Tiptap JSON, JSONB, nullable).
- `ManualSection.bodyHtml` — sanitized HTML cache (existing reader).
- `ManualSection.lockVersion` — integer, default 0.
- `ManualVersion.bodyJson` + `bodyHtml` — version snapshot.

### Backend flow (update)
1. Receive `{ titleEn?, titleMm?, bodyJson?, status?, keywords?, expectedLockVersion }`.
2. Validate `bodyJson` shape (`{ type: "doc", content: [...] }`). Reject unknown node types.
3. Generate HTML via `@tiptap/html/server` `generateHTML(bodyJson, extensions)`.
4. Sanitize with existing `sanitizeHtml` (images on, fonts on, colours on, tables on, attachmentIds = this page's attachments).
5. Atomic update: `updateMany where slug + lockVersion = expected`. If count 0 -> 409.
6. On success, increment `lockVersion`, write audit log, create version snapshot (if changed).
7. All writes in one Prisma transaction.

### Frontend flow (editor)
1. Load section via `GET /api/manual/manage/sections/:slug` (returns bodyJson + bodyHtml).
2. If bodyJson present, load into Tiptap. Else convert bodyHtml -> JSON client-side (or show empty).
3. Edit in Tiptap. Image insert uses existing screenshot upload route; store attachmentId in node.
4. Autosave debounced 1.5s: send bodyJson + expectedLockVersion. Strip ticketed URLs via restoreStoredPaths before save.
5. Show status: idle / saving / saved / error / conflict.
6. On 409: keep content, show banner, offer reload or overwrite.

### Reader flow (unchanged)
1. `GET /api/manual/sections/:slug` returns bodyHtml (sanitized cache).
2. `ManualBody` renders HTML and mints fresh tickets for `/api/attachments/...` images (existing).

## Image attachment lifecycle

1. Upload: editor calls `POST /api/manual/manage/sections/:slug/screenshot`. Multer (5 MB, MIME sniffing) stores file in `UPLOAD_PATH`. Attachment row gets `manualSectionId`. Response returns `{ id }`.
2. JSON storage: Tiptap image node stores `{ type: "image", attrs: { attachmentId: "<uuid>", alt } }`. No URL, no ticket, no Base64.
3. Custom extension: extend Tiptap `Image` with `attachmentId` attribute. `renderHTML` emits `<img src="/api/attachments/<id>/download" />`.
4. Reader retrieval: backend `generateHTML` emits bare attachment path. `sanitizeHtml` keeps only attachment srcs that belong to this page.
5. Fresh ticket: `ManualBody` blanks src, calls `POST /auth/media-ticket`, sets src to ticket URL (existing `mintReaderUrl`).
6. Editor preview: `mintPreviewUrl` (existing) for display; `restoreStoredPaths` reverts to bare path before save.

No ticket URL is ever persisted. No permanent public URL is exposed.

## JSON / HTML synchronization

- Source of truth: `bodyJson`.
- Client sends `bodyJson` (and `expectedLockVersion`). Client may also send `bodyHtml` but backend ignores it.
- Backend validates `bodyJson`, generates HTML via `@tiptap/html/server`, sanitizes, stores both in one transaction.
- Version snapshot stores both `bodyJson` and `bodyHtml`.
- Validation rejects unknown node types, invalid structure, and oversized payloads (max 500,000 chars serialized).

## Atomic optimistic locking

- Client submits `expectedLockVersion` with every update.
- Backend: `prisma.manualSection.updateMany({ where: { slug, lockVersion: expected }, data: { ..., lockVersion: { increment: 1 } } })`.
- If `count === 0`: return HTTP 409 Conflict with current `lockVersion` and latest `bodyJson`/`bodyHtml`.
- No overwrite of another user's changes (atomic where clause).
- Version restore also increments `lockVersion`.
- Frontend on 409: keep unsaved content in editor state (do not discard); show conflict banner; offer "Reload latest" or "Overwrite (force)". Never silently drop content.

## Existing HTML migration and rollback

### Migration
- One-time script using `@tiptap/html/server` `generateJSON(html, extensions)`.
- Run on a DB backup / staging first. Compare text extraction before/after to detect content loss.
- Write `bodyJson` only. Leave `bodyHtml` untouched.
- If conversion fails or loses content, set `bodyJson = null` and keep `bodyHtml`.
- Document unsupported HTML elements found during dry run.

### Rollback
- Option 1: restore DB from backup taken before migration.
- Option 2: `UPDATE manual_sections SET body_json = NULL` (reader keeps using bodyHtml).
- `ManualVersion` retains prior snapshots for restore via existing restore-version endpoint.
- Migration is additive (nullable column), so rollback never breaks the reader.

## Tiptap version recommendation

- Use **Tiptap v3** (stable since 2025-07-12). Pin all packages to one 3.x release.
- React 18: `@tiptap/react` v3 peer deps support React 17/18/19.
- TypeScript 5.5: supported.
- Required packages (frontend): `@tiptap/react`, `@tiptap/pm`, `@tiptap/starter-kit`, `@tiptap/extension-image`, `@tiptap/extension-table`, `@tiptap/extension-link`, `@tiptap/extension-underline`, `@tiptap/extension-placeholder`.
- Backend: `@tiptap/html` (+ `@tiptap/starter-kit`, `@tiptap/extension-*`), use `@tiptap/html/server` for `generateHTML`/`generateJSON`.
- Breaking changes vs v2: lists/tables moved to combined packages; UndoRedo in `@tiptap/extensions`; TextStyleKit; Placeholder `considerAnyAsEmpty` removed; UMD builds removed; Floating UI peer dep for menus.
- Do not mix v2 and v3 packages.

## Autosave reliability

- Debounce 1.5s after last change.
- Request sequence numbers to ignore out-of-order responses.
- Flush pending save on unmount and `beforeunload`.
- Status UI: idle / saving / saved / error / conflict.
- Retry with exponential backoff (1s, 2s, 4s) plus manual retry button.
- On 409: keep content, show banner, offer reload or overwrite.
- Never silently discard unsaved content.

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

Migration: `ALTER TABLE manual_sections ADD COLUMN body_json jsonb, ADD COLUMN lock_version int NOT NULL DEFAULT 0;` and equivalent for `manual_versions`. Additive and nullable; backward compatible.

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

## Implementation phases

1. Phase A — DB migration (bodyJson + lockVersion), additive only.
2. Phase B — Backend validation, HTML generation, sanitize, transaction, 409.
3. Phase C — HTML -> JSON migration script (staging first, backup).
4. Phase D — Frontend Tiptap v3 install + editor swap + Tailwind toolbar.
5. Phase E — Autosave + status + conflict handling + image insert.
6. Phase F — Reader TOC auto-generation (optional) + image ticket (existing).
7. Phase G — Tests (security, migration, autosave, conflict).

Each phase built and tested on Testing (:8030) before the next. Production only after approval.

## Unresolved risks

1. Module resolution: `@tiptap/html/server` uses ESM; NestJS uses CommonJS. Must be tested before committing to server-side generation. Fallback: generate HTML on the frontend and send both, but that violates "do not trust client HTML" — so resolve ESM first.
2. Migration fidelity: complex existing HTML (nested tables, custom styles) may lose structure during conversion. `bodyHtml` is preserved so the reader is unaffected; only the editor's structured view degrades.
3. Bundle size increase (~150 KB gzipped) from Tiptap.
4. Concurrent editing is rare but must be handled (409 + conflict UI).

## Final statement

The design is ready for implementation. No major architectural change is required.
The existing AMS stack (React 18, NestJS 10, Prisma 5, PostgreSQL 16, Multer,
JWT, RBAC, Tailwind) is reused. Tiptap v3 is frontend-only. The DB change is
two additive nullable/defaulted columns. Existing sanitizer, audit, version
history, permission and upload infrastructure are all reused.

Awaiting approval before implementation begins.
