# Photo Upload Security Review & Photo Preview Performance Plan

Date: 2026-12-19
Scope: photo/file upload paths in `/opt/admin` (attachments, announcements, manual, messages, licenses, assets, fleet, cars/odometer, ferry, inventory) and the Messages photo preview path.

## 1. Security checklist result

Legend: ✅ present · ⚠️ partial · ❌ missing

| # | Security measure | Status | Evidence / note | Risk | Recommendation |
|---|---|---|---|---|---|
| 1 | Do not send token in URL query | ⚠️ Partial | Upload POSTs use `Authorization: Bearer` (`Messages.tsx uploadFile`, `TicketMedia.tsx`, `AttachmentPanel.tsx`). Media GETs cannot send a header, so a short-lived (60 s), single-use, path-bound ticket is sent as `?ticket=` (`auth/media-ticket.service.ts`, `auth/jwt-auth.guard.ts`). The session JWT is not in the URL, but a token still appears in the URL/logs. | Medium | Keep the short ticket as the minimum fix, or move preview loads to `fetch` with Authorization header and a blob URL (as `AttachmentPanel.tsx` and odometer already do). |
| 2 | Check file type by magic bytes | ✅ Present | All upload routes validate bytes. Attachments, assets, licenses, fleet, odometer, ferry and inventory use `util/image-sniff.ts`; Messages `/messages/:id/file` and `/messages/send-file` call `validateMessageFile()` (`messages.service.ts`) with `sniffDocumentType`, `sniffImageType`, `imageSize` and `declaredTypeMatchesBytes` before Telegram (Phase 1, `8d0e851`). | Low | Keep; Messages regression tests are in `backend/test/messages-send.test.ts`. |
| 3 | Whitelist allowed extensions/types | ✅ Present | Attachments whitelist MIME and derive extension from MIME; raw `application/zip` was removed in Phase 4 (`c4455c9`). Messages now allow only JPEG, PNG, WebP, PDF, DOCX, XLSX, TXT, CSV (Phase 1, `8d0e851`). Inventory checks extension plus sniffed type; other routes allow images/PDF only. | Low | Keep allowlists reviewed when a new upload type is added. |
| 4 | Server-generated UUID/random filename | ✅ Present | `attachments.service.ts`, `licenses.service.ts`, `fleet/vehicle-photos.service.ts`, `assets.service.ts`, `inventory.service.ts`, `cars/odometer-capture.service.ts` use `crypto.randomUUID()` plus extension derived from sniffed/validated type. Messages files live in Telegram; only the original display name is stored. | Low | Keep. Ensure all new upload routes follow the same rule. |
| 5 | Store outside web root / disable script execution | ✅ Present | Files are written under `UPLOAD_PATH=/app/uploads` (Docker volume). Nginx serves only the SPA from `/usr/share/nginx/html` and proxies `/api`; uploads are never under the web root and are streamed through guarded API routes. | Low | Keep. Also set explicit `0750` on upload root/subdirs created without a mode (attachments/inventory). |
| 6 | Only authenticated/authorized users can upload | ✅ Present | `JwtAuthGuard` is global; upload routes add permissions: attachments `attachments.use`, manual `manual.manage`, messages `messages.reply`, licenses `licenses.manage`, assets `assets.manage`, fleet `fleet.manage`, inventory `inventory.manage`, cars/ferry guarded plus service checks. | Low | Keep. Review any new route for both auth and permission decorators. |
| 7 | Per-user upload volume / count limits | ✅ Present | Phase 3 (`59977ac`) adds a global `UploadThrottleGuard` after auth/permission checks and before Multer: default 30 uploads/hour and 200 MB/day per user, configurable by `UPLOAD_RATE_LIMIT_PER_HOUR` and `UPLOAD_QUOTA_MB_PER_DAY`; excess returns 429 with `Retry-After` and writes `UPLOAD_RATE_LIMITED` audit WARNING. Caveat: counters are in memory (reset on backend restart); alerts are not wired. | Low | Keep; move counters to shared persistent storage if running multiple backend instances or if restarts must not reset quota, and add alerting on repeated 429s. |
| 8 | Size limit before buffering | ✅ Present | Every upload route has a Multer limit. Phase 2 (`8d0e851`) added `limits: { fileSize: 5 MB, files: 1 }` to attachments upload, manual screenshot and inventory image; existing routes already had 2 MB or 5 MB limits. Nginx still caps the whole body at `6m`; service-level size checks remain as a final guard. | Low | Keep; new upload routes must keep the Multer limit before buffering. |
| 9 | ZIP decompression bomb check | ✅ Present | Phase 4 (`c4455c9`) removed raw `application/zip` from the attachment allowlist and added `assertSafeArchive()` in `util/upload-security.ts` for DOCX/XLSX. It parses the central directory without extraction and refuses >1000 entries, >50 MB expanded size, >100× compression ratio above 1 MB, path traversal, encrypted entries and ZIP64. | Low | Keep; re-check the limits if a future feature needs larger archives or actual extraction. |
| 10 | Separate origin / sandbox domain for uploads | ❌ Missing | Media is served from the same origin via `/api/...`; frontend CSP allows `img-src 'self' data: blob:`. No separate cookieless domain. | Medium | Serve stored media from a separate domain/subdomain (cookie-less, sandboxed), or keep same-origin only with strict CSP/headers and nosniff. |
| 11 | `X-Content-Type-Options: nosniff` | ✅ Present | Global middleware in `main.ts`, repeated in stream endpoints (attachments, messages photo, licenses, fleet, assets, inventory), and in `nginx.conf`. | Low | Keep. |
| 12 | `Content-Disposition: attachment` for non-previewable types | ✅ Present | Attachments `download` always uses `content-disposition: attachment`. Inline routes serve only sniffed images/PDF and add `CSP default-src 'none'; sandbox` (licenses, fleet, assets, inventory; messages photo fixed `image/jpeg`). Odometer photo is inline sniffed image via `sendFile` and relies on global nosniff. | Low | Keep. Optionally add `Content-Disposition`/CSP to the odometer photo route for consistency. |
| 13 | Server-determined `Content-Type` | ✅ Present | Licenses/fleet/assets/odometer/inventory store MIME from sniffed bytes. Attachments store validated declared MIME (`declaredTypeMatchesBytes`). Messages photo response is hard-coded `image/jpeg`; message upload uses client MIME only to choose Telegram `sendPhoto` vs `sendDocument`. | Low | Store the sniffed MIME for attachments too; still validate declared MIME as a second gate. |
| 14 | Disallow SVG or serve it sandboxed | ✅ Present | SVG is absent from all upload allowlists (`ALLOWED_MIME`, `sniffImageType`, `sniffAnyImage`, inventory). Asset/fleet code explicitly comments that SVG is excluded. Generated QR SVG is app output, not upload. | Low | Keep. |
| 15 | Re-encode images / strip metadata | ✅ Present | `stripPhotoMetadata` now runs on every uploaded image: assets, fleet, licenses, odometer/ferry, attachments (announcements/manual/supporting papers) and inventory. It drops EXIF/XMP/PNG text/WebP EXIF and GIF comments + non-essential application extensions (XMP/Photoshop), while keeping animation loop and colour-profile extensions. Pixels are preserved; no full re-encode. | Low | Consider full re-encode only if a stronger guarantee than segment removal is required later. |
| 16 | AV / YARA / ClamAV scan | ✅ Present | Phase 4 (`c4455c9`) adds a ClamAV service in `compose.yaml` (persistent DB volume, healthcheck) and `assertSafeUpload()` in `util/upload-security.ts` using clamd `INSTREAM` before disk/Telegram/document download. Virus findings are refused with 422 and audited as `UPLOAD_VIRUS_BLOCKED`; scanner outage fails closed with 503 (`UPLOAD_SCAN_UNAVAILABLE`). The check covers attachments, inventory, fleet photos, licenses, assets (including CSV import), odometer/ferry photos, Messages files and pending Telegram odometer photos. | Low | Keep ClamAV signatures updated; consider adding admin alerting for AV hits. |
| 17 | Avoid ZIP or check Zip Slip / bomb | ✅ Present | Raw ZIP is rejected by the attachment allowlist and Messages allowlist; DOCX/XLSX archive paths are checked for `..`, absolute paths, entry/size/ratio bombs, encryption and ZIP64 before storage (Phase 4, `c4455c9`; see #9). | Low | Keep raw ZIP disallowed unless a business need is documented and archive checks remain mandatory. |
| 18 | CDR for PDF/DOCX | ❌ Missing | PDFs and DOCX/XLSX are stored and downloaded as uploaded; no Content Disarm and Reconstruct. | Medium | For high-risk/internal files, use CDR (or re-render PDFs to images) before serving. |
| 19 | Upload logging and monitoring | ⚠️ Partial | Upload audit rows exist and Phase 3/4 added `UPLOAD_RATE_LIMITED`, `UPLOAD_ARCHIVE_REJECTED`, `UPLOAD_VIRUS_BLOCKED`, `UPLOAD_SCAN_UNAVAILABLE` (WARNING). Still no alerting, dashboard or metrics for upload spikes, repeated rejections or AV hits. | Medium | Add alerts/metrics on rejected uploads, AV hits, quota breaches and large/mismatched files. |
| 20 | WAF checks for web shells | ❌ Missing | Nginx is a plain reverse proxy + static server; no WAF or web-shell pattern scanning. | Medium | Add a WAF (or ModSecurity/cloud WAF) rule set for upload endpoints and common web-shell patterns. |
| 21 | CSRF protection | ✅ Present (by design) | No cookie session. Session JWT is kept in `localStorage` and sent as `Authorization: Bearer`; CORS is restricted to configured origins. Cross-site form posts cannot add the header, so classic CSRF does not apply. No explicit CSRF token is used. | Low | Keep Bearer-token design; avoid moving auth to cookies without adding CSRF tokens/SameSite protections. Note: `localStorage` token has XSS exposure, mitigated by strict CSP. |
| 22 | SQL injection protection | ✅ Present | Data access uses Prisma query API. One `$executeRawUnsafe` in `fleet.service.ts` inlines a vehicle-type name, but the name is regex-validated `/^[A-Z][A-Z0-9_]{1,31}$/` before use. | Low | Keep regex validation; prefer `Prisma.sql`/parameterized identifiers or a migration for enum changes instead of raw SQL. |
| 23 | HTML-encode original filename on display | ✅ Present | Filenames are rendered as React text (`{a.filename}` etc.), which escapes HTML; manual editor strips quotes/angle brackets from `alt`; `Content-Disposition` uses `encodeURIComponent` or a character whitelist. Rich HTML goes through the sanitizer (`sanitizeHtml`) before render. | Low | Keep. Avoid inserting filenames with `dangerouslySetInnerHTML`. |

## 1a. Phase 1–4 delivery update (2026-12-19)

| Phase | Status | Commit | Implemented | Verification |
|---|---|---|---|---|
| 1 — Messages upload validation | ✅ Done | `8d0e851` | Magic-byte checks, allowlist (JPEG, PNG, WebP, PDF, DOCX, XLSX, TXT, CSV), size check and HTML/XML-text rejection before Telegram; raw ZIP/GIF/legacy Office rejected. | `messages-send.test.ts`: 9 passed; deployed testing/prod. |
| 2 — Multer size limits | ✅ Done | `8d0e851` | 5 MB, 1 file limits added to attachments upload, manual screenshot and inventory image routes; service checks retained. | Full suite passed; container dist checked. |
| 3 — Per-user upload throttle | ✅ Done | `59977ac` | Global guard after auth/permission, before Multer: 30 requests/hour + 200 MB/day by default (env configurable), 429 + `Retry-After`, audit `UPLOAD_RATE_LIMITED`; in-memory counters. | `upload-throttle.test.ts`: 6 passed; full suite 105/105 at commit. |
| 4 — ClamAV + archive checks | ✅ Done | `c4455c9` | ClamAV INSTREAM scan fail-closed with 422/503, audit actions, DOCX/XLSX central-directory safety checks, raw ZIP allowlist removal, ClamAV compose service/volume/healthcheck; applied to all upload/write paths including Messages and Telegram pending photos. | `upload-security.test.ts`: 6 passed; full suite 106/106; EICAR found and clean file OK from both backend containers. |

All four phases are deployed to testing (`:8030`) and production (`:80`) with health checks passing. Backups of changed files are in server `/tmp/phase1..phase4-backup/`; production was not tested with a real browser upload of an infected/oversized file, and quota counters are in memory.

**Follow-up completed:** attachment and inventory images now strip metadata through the shared `stripPhotoMetadata`, including GIF comments and non-essential application extensions (#15).

**Remaining after Phase 1–4:** WAF/web-shell rules (#20), separate media origin (#10), PDF/DOCX CDR (#18), audit alerting/monitoring (#19), media ticket in URL (#1), persistent/shared quota storage for multi-instance or restart-safe quota, and the Messages photo preview caching/thumbnail plan (§6).

## 2. Remaining fully missing measures (priority order)

1. **WAF / web-shell scanning (#20)** — nginx remains a plain reverse proxy with no WAF rule set.
2. **Separate media origin (#10)** — uploads are still served same-origin via `/api`.
3. **PDF/DOCX CDR (#18)** — no content disarm/reconstruct; PDFs are only checked for the `%PDF-` header and served as attachments/sandboxed.

## 3. Remaining partial measures and required fixes

- **Token in URL (#1):** Upload uses headers, but media previews still use a short-lived single-use `?ticket=`. Fix: prefer `fetch` + Authorization + blob URL for previews/downloads; if `?ticket=` stays, keep short TTL, single-use, path binding and avoid logging query strings.
- **Metadata stripping (#15):** Completed — attachments and inventory images (including GIF comments and XMP/other non-essential application extensions) now run through `stripPhotoMetadata`; only an optional full re-encode remains as future hardening.
- **Audit monitoring (#19):** Rejections are now audited (`UPLOAD_RATE_LIMITED`, `UPLOAD_ARCHIVE_REJECTED`, `UPLOAD_VIRUS_BLOCKED`, `UPLOAD_SCAN_UNAVAILABLE`) but there is still no alerting/dashboard/metrics.
- **Rate/quota durability (#7):** Counters are in-memory and reset on restart; use shared persistent storage if multiple backend instances are added.
- **Messages photo preview performance (§6):** Findings/plan recorded below; local cache, thumbnails, blob reuse and in-flight deduplication are not implemented yet.

### Post-implementation note (2026-12-19)

The earlier re-check items (Messages validation gap, HTML-as-text gap, missing Multer limit) are fixed by Phase 1–2. PDF validation remains header-only; keep PDFs attachment/sandboxed until CDR (#18) exists.

### Re-check notes (2026-12-19, second pass)

- Confirmed all `FileInterceptor` / `AnyFilesInterceptor` usages: only attachments upload, manual screenshot and inventory image lack a Multer `fileSize` limit (finding #8 is accurate). All other upload routes have limits.
- Confirmed ferry manual/correction uploads require `ferry.manage`; messages file uploads require `messages.reply`; no missing permission guard was found on an upload route.
- `sniffDocumentType` treats any printable text as `text/plain`, so an HTML/JS file declared as `text/plain` can pass the byte check and be stored as `.txt`. Current download headers (`Content-Disposition: attachment`, `nosniff`, CSP sandbox) prevent browser execution, so this is defense-in-depth, not an immediate XSS. Recommend rejecting HTML-like content or forcing the sniffed type.
- PDF validation checks only the `%PDF-` header. This matches the existing CDR gap (#18); keep PDFs served as attachments/sandboxed until CDR or PDF re-rendering exists.
- No new unauthenticated upload path or missing authentication was found in the second pass.

## 4. Overall security rating: **Low–Medium** (reduced from Medium after Phase 1–4)

Reason: The high-priority gaps — Messages content validation, pre-buffer size limits, per-user rate/quota, ClamAV scanning and ZIP/DOCX archive checks — are closed and deployed to testing and production, with dedicated regression tests and full suite 106/106. Remaining risk is Medium/Low defense-in-depth: no WAF, same-origin media, no CDR, audit alerting missing, the media ticket still appears in preview URLs, and throttling counters are in memory. No unauthenticated upload exploit was found.

## 5. Top 3 immediate fixes — status and next priorities

Completed (tested and deployed):

1. ✅ **Validate message attachment uploads by magic bytes and an allowlist** — Phase 1, commit `8d0e851`.
2. ✅ **Add Multer `fileSize` limits to every upload route and add per-user upload rate/quota limits** — Phase 2 + Phase 3, commits `8d0e851` / `59977ac`.
3. ✅ **Add malware scanning (ClamAV) and block/quarantine risky files (including ZIP by default)** — Phase 4, commit `c4455c9`. Raw ZIP is disallowed; DOCX/XLSX archive checks remain.

Next priorities:

1. **WAF/web-shell rules (#20)** in front of upload endpoints.
2. **PDF/DOCX CDR (#18)** (or PDF re-render to images) and explicit sandboxed serving for PDFs.
3. **Audit alerting (#19)**, then media origin (#10), persistent quota storage and the Messages photo preview plan (§6). (#15 metadata stripping is completed.)

## 6. Photo preview loading investigation (Messages photo preview)

### Findings

1. **Every photo request calls Telegram on demand, twice.** `GET /api/messages/:id/photo` (`messages.controller.ts`) calls `messages.photoFileFor(id)` then `telegram.exportPhoto(fileId)`. `exportPhoto` → `fetchPhoto` calls Telegram `getFile` and then downloads the file from `https://api.telegram.org/file/bot<token>/...` (`telegram.service.ts`). There is **no local cache, no disk storage, and no in-flight deduplication** for previously fetched photos. Every reopen of a photo repeats both external calls.
2. **No thumbnail endpoint.** In the chat list, each `TicketImg` loads the full photo from `/api/messages/:id/photo` and only scales it down with CSS (`Messages.tsx`, `max-w-[300px]`). Large Telegram photos are downloaded at full size for every thumbnail.
3. **Two requests per photo plus re-fetch on lightbox.** `TicketImg` first mints a ticket with `POST /auth/media-ticket`, then sets the image URL (`TicketMedia.tsx`). Opening the lightbox renders `ZoomableImage` with the same path, which mints another ticket and fetches the photo from Telegram again — the loaded thumbnail blob/URL is not reused.
4. **Single-use ticket URLs defeat browser caching.** Each ticket URL is unique (`?ticket=<random>`), so `Cache-Control: private, max-age=3600` on the photo response rarely or never produces a cache hit. Every remount/retry fetches from Telegram again.
5. **Retries multiply the delay.** Failed/dead photos remint tickets up to a capped count per message (`Messages.tsx photoTried`), and `TicketImg` retries once plus refreshes on error; each retry is another ticket POST + Telegram fetch.
6. **Concurrent page load amplifies latency/rate limits.** A conversation with many photos triggers many parallel ticket POSTs and many parallel Telegram `getFile` + file downloads. Telegram API rate limits and network latency then make the list/lightbox slow or show placeholders for a long time.

### Improvement plan

1. **Cache Telegram photos locally on first fetch** (keyed by Telegram `fileId` / message id) under `UPLOAD_PATH/message-photos`, with metadata (mime, size, fetched time) and an LRU/TTL cleanup. Serve subsequent requests from disk.
2. **Add a thumbnail variant** (e.g., `?size=thumb`, resize once and cache) for the chat list; load the full image only when the lightbox opens or the user clicks.
3. **Reuse one loaded blob for thumbnail and lightbox** (store `URL.createObjectURL(blob)` per message) or fetch previews with `fetch` + `Authorization` header → blob, avoiding the ticket POST and allowing stable cacheable URLs.
4. **Deduplicate in-flight requests** by `fileId` (share one promise for concurrent requests) and cache Telegram `getFile` results for their validity window (Telegram file paths are valid for a limited time).
5. **Add timeout and failure caching** for dead photos (e.g., 404 marker in DB/cache) so dead images do not retry repeatedly.
6. **Keep `loading="lazy"` and add request prioritization/limits** (e.g., limit concurrent Telegram downloads) to avoid rate-limit bursts on long conversations.
7. **Add response validators (`ETag`/`Last-Modified`)** and a stable URL scheme (auth via header/blob) so the browser can cache images normally.

### Expected outcome

After local caching + thumbnails, first view of a new photo still depends on Telegram, but revisits, lightbox open, and page remounts become local-disk reads. The ticket/latency chain and repeated external calls will be removed from the common path.
