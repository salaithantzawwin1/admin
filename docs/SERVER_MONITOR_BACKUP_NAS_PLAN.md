# Backup & NAS — Audit and Implementation Plan

Status: Phases 1–3 implemented; Phase 4 host prerequisites, compose mounts, docs, production systemd timer, and :8030 test scheduler units installed on 2026-12-28 (legacy cron cutover NOT done; real NAS mount/test succeeded on 2026-12-28)
Date: 2026-12-27  
Code baseline: `3e8ed80` (server `/opt/admin`)  
Related: `docs/DEPLOYMENT.md`, `docs/CRON_AUDIT.md`, `scripts/server/backup-db.sh`, `scripts/server/backup-uploads.sh`

This document audits Feature 3 and Feature 4 of the attached request against the actual AMS repository and defines an implementation plan. Features 1–2 (topbar CPU/RAM pills and Dashboard Ubuntu Server Status card) are already implemented and are excluded from this plan; no changes to them are planned. This document is docs-only: no code, schema, config, or deploy change is made by this plan.

---

## 1. Audit summary (attached request vs current repo)

Out of scope (already implemented; no changes planned): topbar CPU/RAM pills, Dashboard Ubuntu Server Status card, and `GET /api/server-stats`.

| Attached feature | Current state | Evidence / gap |
| --- | --- | --- |
| Feature 3 — Backup & NAS page | **Not implemented** | No backup/NAS module, route, page, or sidebar item. `/opt/admin/backup` and `/mnt/nas-backup` do not exist. No CIFS mount; `cifs-utils` is not installed on host. |
| Feature 4 — Schedule, retention, backup job, APIs, timers | **Not implemented; legacy cron exists** | Host crontab still runs legacy `backup-db.sh` (02:30 Yangon → `/opt/admin/backups/ams-prod_*.sql.gz`, 14 days) and `backup-uploads.sh` (03:00 Yangon → `/opt/admin/backups/ams-uploads_*.tgz`). No code backup, no NAS upload, no editable schedule, no backup history table/API, no systemd timers. |

### 1.1 Important environment facts found

- AMS stack: **NestJS 10 + Prisma 5 + PostgreSQL 16** backend (`ams-backend-1`, Node 20, container runs as root) and **React 18 + Vite + Tailwind** frontend. There is no Flask/Python backend.
- Authentication: global `JwtAuthGuard`, `RolesGuard`, `PermissionsGuard` (`backend/src/app.module.ts`). `@Roles(RoleName.SYSTEM_ADMIN)` is supported; audit writes use `AuditService.log()`.
- Production DB credentials live in `/opt/admin/.env.prod` (`POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`). Existing backup script reads this file and runs `docker exec ams-db-1 pg_dump ...` without putting the password in argv.
- Production host: Ubuntu, systemd 259, Python 3.14, `tar`, `rsync`, user `glgadmin` (sudo/docker groups). `cifs-utils` is not installed.
- Host crontab already owns legacy backups; host clock is UTC while app/business time is Asia/Yangon (UTC+6:30, no DST). Any new schedule must use Yangon time explicitly.
- Existing `backups/` directory contains legacy DB/uploads backups and deploy backups. It must not be included in a code archive (same risk as `/opt/admin/backup`).

---

## 2. Decisions for this plan

1. **Backup job runs on the host as a systemd-managed Python script**, not inside the backend container. It needs host `/opt/admin`, Docker (`ams-db-1`), `/opt/admin/backup`, NAS mount/CIFS and root-only mount privileges. The backend container cannot call `systemctl` or `mount.cifs` safely.
2. **Editable schedule uses a shared config file + short-interval scheduler**, not static per-schedule systemd timers. Backend writes config atomically to `/opt/admin/backup/config.json`; host `backup-job.py --tick` runs from a systemd timer every 10 seconds, checks the Yangon-time schedule, and processes queued test/manual requests. This allows UI edits without a privileged API-to-systemctl bridge.
3. **Use shared files for config/history/queue** (`/opt/admin/backup/`) rather than a new Prisma table: no DB migration, host job and NestJS API both read/write the same directory, and the job does not need database write credentials beyond existing dump access. Add a bind mount from `./backup` (prod) to `/opt/admin/backup` in the backend container; use a separate dir/env for testing so prod/test schedules do not collide.
4. **Preserve the existing uploads backup and legacy DB backup until cutover.** The attached spec covers only DB and code; uploads (driver/odometer photos) are critical and currently backed up by `backup-uploads.sh`. Keep the uploads cron running. Disable the legacy DB cron only after new daily backups pass verification, unless the product owner chooses to keep both.
5. **No hardcoded sample NAS IPs in production UI.** Presets come from server config/env (`BACKUP_NAS_PRESETS`, JSON/CSV of actual UNC shares confirmed by the product owner). Accept `smb://host/share[/sub]` input by normalizing it to `//host/share[/sub]`; validate UNC host/share format for `mount.cifs` and reject malformed paths.
6. **Password handling:** store the NAS password only in the host config/credentials file with mode 0600; never log or return it. The UI never pre-fills bullet characters as the password value: empty input means “keep existing password”, saved state is shown with `hasPassword: true` + masked placeholder. Hint text says stored on the server with restricted file permissions, not “encrypted”, unless encryption is added later.
7. **History breakdown and status:** run record keeps required `deleted_old_files` (total) and adds `deleted_old_local` / `deleted_old_nas`. Status is derived: `success` only when local succeeds (and NAS succeeds when enabled), `partial` when local succeeds but NAS fails/disabled target fails, `failed` when local fails. Size is shown whenever a backup file exists; `—` only when no file was created.
8. **Server-side Yangon previews:** next-run and cron previews are computed by the backend in `Asia/Yangon` and returned in status/config payloads; the frontend never computes next-run with the browser’s local timezone.

---

## 3. Implementation plan

### Phase 1 — Host-side backup engine (Python, stdlib + existing system tools)

New files:
- `scripts/server/backup-job.py` — main runner (`--tick`, `--run daily|weekly|manual`, `--test-connection`, `--status`).
- `scripts/server/systemd/ams-backup-scheduler.service`
- `scripts/server/systemd/ams-backup-scheduler.timer` (`OnBootSec=10s`, `OnUnitActiveSec=10s`, `AccuracySec=1s`) — ticks schedule processing every 10s; `flock` prevents overlap.
- `scripts/server/bench/` or `scripts/server/tests/test_backup_job.py` — unit tests using temp dirs and mocked DB dump/tar.

Script requirements:
- **Constants at top:** `EXCLUDE_PATTERNS` = `/opt/admin/backup`, `/opt/admin/backups` (legacy backups), `__pycache__`, `node_modules`, `.git`, `venv`, `.venv`, `*.log`, `tmp/`, `cache/`. Never allow `/opt/admin/backup` inside a code archive.
- **DB source:** read `.env.prod` without logging secrets; PostgreSQL dump via `docker exec ams-db-1 pg_dump -U <user> -d <db> --no-owner` (stdout to temp file; no password in argv). Verify complete dump marker and non-zero table count. Structure adapters for MySQL/SQLite if `DATABASE_URL` provider is ever not PostgreSQL; AMS currently uses PostgreSQL only.
- **Code source:** archive `/opt/admin` using the constant exclude list; do not dereference symlinks outside root; weekly only.
- **Archive format:** temp staging tree → `tar.gz`:
  - daily: `db/dump.sql` + `manifest.json`
  - weekly: `db/dump.sql` + `code/...` + `manifest.json`
  - manual: same as selected content; default database only.
- **Manifest:** `type`, `created_at` (ISO with offset), `sources`, payload `size`, and payload `checksum` (SHA-256). Because a final archive cannot contain its own archive checksum, store the final archive SHA-256 in the run record (and optional `.sha256` sidecar); use it for “Verify after upload”. Document this resolution.
- **Naming:** daily `ams-db-daily-YYYYMMDD.tar.gz`; weekly `ams-full-weekly-YYYYWW.tar.gz` (ISO year/week); manual `ams-manual-YYYYMMDD-HHMMSS.tar.gz`. Use atomic temp file + rename.
- **Local + NAS destinations:** local root fixed `/opt/admin/backup`; NAS mount point default `/mnt/nas-backup`. If NAS unreachable or upload fails, local backup still succeeds and run record has `local_status=success`, `nas_status=failed`; never throw away a successful local backup. Retry happens on next scheduled run.
- **SMB/CIFS:** install `cifs-utils` on host; normalize `smb://host/share` → `//host/share` and validate UNC path before mounting; mount with `mount.cifs` using a temporary mode-0600 credentials file (never password in argv/logs); options include `vers=3.0`, `credentials=...`, mode; create/delete a unique write-test file for `test-connection`; always remove temp credentials. `test-connection` must verify reachable **and writable** and return the resulting connection state for the status bar.
- **Verify after upload:** when enabled, compare SHA-256 of local file and copied NAS file; failure marks `nas_status=failed` but keeps local.
- **Retention/FIFO:** after successful run, for local then NAS:
  - only regular files directly in the allowed root whose basename matches the allowed backup regex; non-backup files such as `RESTORE_GUIDE.md` are excluded and never deleted on local or NAS;
  - sort oldest first by filename timestamp;
  - delete files older than `local_days` / `nas_days` (defaults 60/180);
  - never delete the most recent successful backup;
  - resolve path with `Path.resolve()` and verify it is inside the allowed root before unlink (blocks `../` escape);
  - log every deletion (timestamp, filename, reason) and increment both the total `deleted_old_files` and the split counters `deleted_old_local` / `deleted_old_nas` in run history; if NAS unavailable skip NAS retention without failing local.
- **Config/state files** in `/opt/admin/backup/` (mode 0600/0700, atomic writes):
  - `config.json` — NAS config (share path, mount point, domain, username, password, presets) + switches + retention + schedule;
  - `runs.jsonl` — one JSON object per run; `GET /history` returns last 20 newest first;
  - `queue/` — request/result files for `test-connection`, `backup-now`, `reset` from API;
  - `backup.log` — host job log (never log NAS/DB passwords).
- **Schedule:** store time strings (`HH:MM`) and weekly day names; evaluate in `Asia/Yangon` using `zoneinfo`; next-run preview computed with Yangon time; cron preview strings (`0 2 * * *`, `0 3 * * 0` for Sunday). `--tick` runs due daily/weekly if enabled, avoiding duplicate runs by recording last-run date/week in state.

### Phase 2 — Backend Backup & NAS module

New module under `backend/src/backup/`:
- `backup.module.ts`, `backup.controller.ts`, `backup.service.ts`, `backup.dto.ts`.
- Register `BackupModule` in `backend/src/app.module.ts`.
- Keep endpoints under global `/api` prefix:
  - `GET /api/backup/config` — any authenticated user: masked password (`hasPassword: true`), local path/free space/writable, NAS path/connected/free space/error state, switches, retention, configured NAS presets, and server-computed Yangon previews (next run + cron for daily/weekly). Never return plaintext password.
  - `PATCH /api/backup/config` — `@Roles(RoleName.SYSTEM_ADMIN)`: validate and atomically merge config; omitted or empty `password` keeps the existing password, explicit new password replaces it; normalize `smb://` paths to UNC; audit `BACKUP_CONFIG_UPDATED` (no password in old/new values); return updated masked config + live status so the status bar updates after save.
  - `GET /api/backup/schedule` — exact shape required:
    ```json
    {"daily":{"enabled":true,"time":"02:00","type":"database"},"weekly":{"enabled":true,"day":"Sunday","time":"03:00","type":"database+code"},"retention":{"local_days":60,"nas_days":180}}
    ```
  - `PATCH /api/backup/schedule` — `SYSTEM_ADMIN`; validate time `HH:MM`, day enum, retention integers (e.g. 1–3650); audit `BACKUP_SCHEDULE_UPDATED`; write config file; return updated schedule.
  - `GET /api/backup/history` — authenticate; newest runs first, with exact keys `id, started_at, type, content, local_status, nas_status, size_bytes, deleted_old_files`; optional fields `deleted_old_local`, `deleted_old_nas`, `error`, `filename`, `finished_at`, `archive_sha256`.
    - **Legacy response:** without query parameters it returns the last 20 runs as a plain array, unchanged for existing callers.
    - **Pagination and filters:** with any of `page`, `pageSize`, `type`, `status`, or `q` it returns one page:
      ```json
      {"items": [], "total": 45, "page": 1, "pageSize": 20}
      ```
    - `page` defaults to `1` (minimum `1`). `pageSize` defaults to `20` (range `1`–`100`).
    - `type` filters by `daily`, `weekly`, or `manual`. `status` filters by derived overall status: `success`, `partial`, or `failed`. `q` searches `id`, `filename`, `archive_sha256`, `type`, `content`, local/NAS/overall status, `error`, and the Yangon date/time text shown in the UI.
    - Filters run before pagination; `total` is the filtered row count and `items` is the requested page. Out-of-range pages return an empty `items` array with the same `total`.
  - `POST /api/backup/test-connection` — `SYSTEM_ADMIN`; enqueue test request with nonce, wait up to ~15–20s polling result (scheduler ticks every 10s; UI spinner handles latency), return actual `{ ok, message }` or error; never return password. If timeout, return 504/500 `{ error }` with queued status.
  - `POST /api/backup/run` — `SYSTEM_ADMIN`; body optional `{ content: 'database' | 'database+code' }` default `database`; enqueue manual backup, audit `BACKUP_MANUAL_RUN`, return 202/200 with request id; UI polls history/result.
  - `POST /api/backup/reset` — `SYSTEM_ADMIN`; reset config/schedule to defaults (keep local path fixed), clear NAS credentials; audit `BACKUP_CONFIG_RESET`; confirm in UI.
  - All errors return HTTP 500 `{ "error": "..." }` as required; ensure no password included in errors/logs.
- Add `GET /api/backup/status` (or fold into `GET /config`) with local/NAS free space, NAS connected/writable/error state, and Yangon next-run/cron previews for the status bar. Schedule endpoint `GET /schedule` keeps the exact spec shape; previews live in config/status so the spec shape is not polluted.
- Shared directory path configurable via env `BACKUP_WORK_DIR` (default `/opt/admin/backup`); add compose bind mounts:
  - prod backend: `./backup:/opt/admin/backup`
  - test backend: `./backup-test:/opt/admin/backup` (separate schedule/history; avoids prod/test collision)
  Ensure dir exists (`mkdir -p /opt/admin/backup /opt/admin/backup-test`) and permissions allow container root + host job.
- Backend tests: `backend/test/backup-api.test.ts` (schedule shape, defaults, validation, role enforcement 401/403, masked password, history last 20, reset) and `backend/test/backup-job.test.ts` or Python unit suite for retention/safe-path/exclude naming; register new Node suite in `backend/test/run-all.js`.

### Phase 3 — Frontend Backup & NAS page

Files:
- New `frontend/src/pages/BackupNas.tsx`.
- `frontend/src/App.tsx`: lazy import and route `/backup-nas`.
- `frontend/src/components/Layout.tsx`: add new **System** sidebar group (do not disturb existing Administration group) with only `{ to: '/backup-nas', label: 'Backup & NAS', icon: ... }`; show to `SYSTEM_ADMIN` (and optionally ADMINISTRATION for read if approved). Do **not** add a separate “Server Status” sidebar item or route — existing topbar/Dashboard card remain unchanged. Add a suitable SVG glyph to `NavIcons.tsx` if no existing icon fits.
- Reuse `PageHeader`, `Card`, `Button`, existing inputs/selects/switches, `Toast`, `ConfirmDialog`. No new CSS framework.

UI requirements:
- Three tabs: `⚙️ Configuration`, `⏰ Schedule`, `📜 Recent Backups`; active tab persisted in URL query `?tab=configuration|schedule|history` for reload/back.
- Always-visible compact status bar below tabs on every tab: local dot green, NAS dot green when connected/writable and red on failure or timeout (grey when NAS backup disabled), local path, NAS path, `Daily(DB) HH:MM`, `Weekly(DB+Code) Day HH:MM`, `Local Nd`, `NAS Nd`; wraps on small screens; updates immediately after schedule/config save and after failed/successful Test Connection.
- **Configuration tab:** Local target card (fixed `/opt/admin/backup`, writable, free space, mini bar) and NAS target card (path, connected status dot, free space, mini bar); form fields: SMB/CIFS path with 2–3 preset chips loaded from server-configured real NAS paths (no hardcoded sample IPs), local mount point default `/mnt/nas-backup`, Domain/Workgroup default `WORKGROUP`, username, password show/hide eye toggle with empty input + masked placeholder when a password is already saved (never pre-fill bullets as value), hint “Stored on the server with restricted file permissions; never returned by the API”, fixed local path with Copy button; switches Enable NAS backup, Keep local copy, Verify after upload (checksum); buttons Test Connection, Save Configuration, Backup Now (defaults database), Reset; per-button spinners, result alert area, toasts.
- **Schedule tab:** Daily Backup (DB only) toggle + time default `02:00`, pill `DATABASE ONLY`, filename pattern, next-run preview (e.g. “tomorrow 02:00”), cron preview `0 2 * * *`; Weekly Backup (DB + code) toggle + day select default Sunday + time default `03:00`, pill `DB + CODE`, filename `ams-full-weekly-YYYYWW.tar.gz`, code source `/opt/admin`, DB source auto, next run/cron preview `0 3 * * 0`, excluded chips = `/opt/admin/backup`, `/opt/admin/backups`, `__pycache__`, `node_modules`, `.git`, `venv`, `.venv`, `*.log`, `tmp/`, `cache/`; next-run/cron previews must display server-computed `Asia/Yangon` values from config/status (refresh after save), not browser-local `new Date()`; Retention Policy cards/inputs local 60 days, NAS 180 days with helper text; dirty dot on Schedule tab and sticky bottom bar Discard / Save; `Ctrl/Cmd+S` saves active tab (Configuration or Schedule); toasts on save; no accidental save when not dirty.
- **Recent Backups tab:** subtitle “All backup runs (local + NAS)”; pagination 20 runs per page with Previous/Next, `Page X of Y`, `Showing a–b of total`, and server-side type/status/search filters that reset to page 1; table columns Time, Type badge, Content badge, Local, NAS Share, Size, Deleted old, Status; Refresh button with skeleton shimmer rows; fetch one page via `GET /api/backup/history?page=1&pageSize=20` (with optional `type`, `status`, `q`); Deleted old shows `{deleted_old_local} local · {deleted_old_nas} NAS` when split counters exist (fallback to total `deleted_old_files`); Size is shown whenever local/NAS file exists (never `—` when local succeeded); status derives `Success` / `Partial` / `Failed` from local/NAS statuses; handle failed NAS row/status visually.
- Responsive: tabs/status bar wrap cleanly; verify existing Dashboard/topbar/sidebar/routing untouched.
- Frontend checks: `npx tsc --noEmit` and `npm run build`; existing UI smoke check on `/backup-nas` and check existing Dashboard/topbar unchanged.

**Mock UI review corrections (must be applied during Phase 3):**
- Recent Backups browses all runs with server pagination (20 per page); the legacy no-parameter `GET /api/backup/history` still returns the last 20.
- Deleted old column uses split local/NAS counters from API, fallback total count.
- Password hint must not claim encryption; input starts empty, saved password uses masked placeholder + `hasPassword`, bullets never submitted as a password.
- Presets use server-configured real NAS paths; `smb://` input normalized to UNC, no hardcoded sample IPs.
- Status bar NAS dot turns red on failure; status/path updates after Save Configuration and failed/successful Test Connection; previews use server `Asia/Yangon` values.
- Exclude chips include `/opt/admin/backups` (legacy backups) in addition to the attached nine entries.
- Sidebar has only **Backup & NAS** under System; no extra “Server Status” page/route in this plan.
- History row must not show `Size —` when local backup succeeded; derive status/size consistently.

### Phase 4 — Host setup, rollback, and documentation

**Status (2026-12-28):** host prerequisites, `/opt/admin/backup` + `/opt/admin/backup-test`, compose bind mounts, and the production systemd timer are installed and verified. No production deploy was done. Legacy cron cutover was **not** done. Real NAS mount/Test Connection success still needs the actual NAS credentials.

#### 4.1 Install (production host)

1. Install CIFS tools only if NAS SMB is used:
   ```bash
   sudo apt-get update
   sudo apt-get install -y cifs-utils
   test -x /usr/sbin/mount.cifs
   ```
2. Create work directories owned by `glgadmin`, mode `0700`:
   ```bash
   install -d -m 0700 -o glgadmin -g glgadmin /opt/admin/backup /opt/admin/backup-test
   ```
   Keep `/opt/admin/backup` for production and `/opt/admin/backup-test` for the `:8030` testing stack. Do not mount host `/opt/admin` or the Docker socket into the backend.
3. Compose wiring (already in `compose.prod.yaml` / `compose.test.yaml`):
   - production backend: `BACKUP_WORK_DIR=/opt/admin/backup`, bind `./backup:/opt/admin/backup`;
   - test backend: `BACKUP_WORK_DIR=/opt/admin/backup`, bind `./backup-test:/opt/admin/backup`;
   - optional preset chips: set `BACKUP_NAS_PRESETS` (JSON list or CSV of real UNC shares) in `/opt/admin/.env.prod` or `.env.test`. Never put NAS credentials or real share paths in UI code.
4. Install and start the production scheduler:
   ```bash
   sudo cp scripts/server/systemd/ams-backup-scheduler.{service,timer} /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now ams-backup-scheduler.timer
   ```
   The service runs `/opt/admin/scripts/server/backup-job.py --tick` as root every 10 seconds with `flock` (no overlap). Unit env: `BACKUP_WORK_DIR=/opt/admin/backup`, `BACKUP_PROJECT_ROOT=/opt/admin`, `BACKUP_ENV_FILE=/opt/admin/.env.prod`.
5. Verify install:
   ```bash
   systemctl is-enabled ams-backup-scheduler.timer   # enabled
   systemctl is-active ams-backup-scheduler.timer    # active
   systemctl list-timers ams-backup-scheduler.timer
   journalctl -u ams-backup-scheduler.service -n 30 --no-pager
   ls -la /opt/admin/backup
   ```
   Queue latency is one tick plus job time; Test Connection waits up to about 18 seconds. Check the journal and log for secrets; never pass passwords in argv.
   Note: the first tick can run a due daily backup immediately when the schedule is due and `last_daily_date` is absent. With an empty NAS share path, expect local success and NAS failure (`NAS share path is not configured`).
   Files written by the root service (archive, `state.json`, `runs.jsonl`, `backup.log`, lock) are root-owned `0600`; the root backend container can read them, while host `glgadmin` can read `config.json` and the queue dir. Do not loosen permissions to `0644`.
6. `:8030` testing stack only: use the committed test scheduler units `scripts/server/systemd/ams-backup-scheduler-test.{service,timer}`. They run as root every 5 seconds against `/opt/admin/backup-test` with `BACKUP_ENV_FILE=/opt/admin/.env.test` and `BACKUP_DB_CONTAINER=ams-test-db-1`; they do not process production `/opt/admin/backup`.
   ```bash
   sudo cp scripts/server/systemd/ams-backup-scheduler-test.{service,timer} /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now ams-backup-scheduler-test.timer
   ```
   Keep test `schedule.daily.enabled` and `schedule.weekly.enabled` false in `/opt/admin/backup-test/config.json` so `:8030` does not run automatic daily/weekly backups; the test timer only picks up API queue requests (Test Connection / explicit manual request). Never point the test UI at production `/opt/admin/backup`. A test tick as root is needed for `mount.cifs`; non-root relies on passwordless `sudo -n`. For a one-off manual tick:
   ```bash
   BACKUP_WORK_DIR=/opt/admin/backup-test BACKUP_PROJECT_ROOT=/opt/admin \
   BACKUP_ENV_FILE=/opt/admin/.env.test BACKUP_DB_CONTAINER=ams-test-db-1 \
   python3 scripts/server/backup-job.py --tick
   ```

#### 4.2 UI: configure and test NAS (SYSTEM_ADMIN)

1. Sign in as `SYSTEM_ADMIN`. Use `http://192.168.100.117:8030` for testing, or `http://192.168.100.117/` after the production deploy.
2. Open **System → Backup & NAS** (`/backup-nas`). The status bar shows Local target and NAS state; a red NAS dot means not configured, unreachable, or failed.
3. In **Configuration**:
   - Enter a UNC share path such as `//192.168.100.250/backup`, or use a preset chip from `BACKUP_NAS_PRESETS`. `smb://host/share` is normalized to `//host/share`.
   - Enter NAS username and password, domain (default `WORKGROUP`), and confirm the mount point (default `/mnt/nas-backup`).
   - The password field starts empty. When a password is saved, the placeholder shows `•••••••• (saved)`; leave the field empty on later saves to keep the stored password. The password is never returned to the browser or written to logs/audit.
   - Click **Save Configuration**. The API validates the path and writes `/opt/admin/backup/config.json` atomically (mode 0600).
4. Click **Test Connection**. The API queues a test request; host scheduler mounts the share (`mount.cifs` with a temporary 0600 credentials file), checks writability with a temporary test file, unmounts, and updates status. Wait for the spinner. Success turns NAS green and shows free/total space. Wrong path, wrong credentials, or an unreachable host shows the error in a red alert. Test Connection tests the **saved** config, so save first.
5. Verify local backup still works without NAS: with NAS disabled/unconfigured/failed, run **Backup Now** or let the daily schedule run. The local archive stays in `/opt/admin/backup`, and history shows `partial` with the NAS failure. Use **Recent Backups** to browse runs page by page and **Schedule** for Yangon-time previews.
6. **Reset** returns NAS, schedule, and retention to defaults while keeping server presets. Re-enter credentials before testing again.

#### 4.3 Rollback

- **Scheduler rollback (no schema change):**
  ```bash
  sudo systemctl disable --now ams-backup-scheduler.timer
  # optional unit cleanup:
  sudo rm /etc/systemd/system/ams-backup-scheduler.{service,timer}
  sudo systemctl daemon-reload
  ```
  Then re-enable or keep the legacy DB cron line `0 20 * * * ... backup-db.sh`. Keep uploads cron `10 20 * * * ... backup-uploads.sh` and watchdog unless separately migrated. Confirm with `crontab -l`.
- **Test scheduler rollback (testing stack only):**
  ```bash
  sudo systemctl disable --now ams-backup-scheduler-test.timer
  # optional unit cleanup:
  sudo rm /etc/systemd/system/ams-backup-scheduler-test.{service,timer}
  sudo systemctl daemon-reload
  ```
  Do not touch production `ams-backup-scheduler.timer`, production `/opt/admin/backup/config.json`, or legacy cron for a test-stack rollback.
- **Data/config rollback:** do not delete `/opt/admin/backups` (legacy backups). To restore Backup & NAS config, replace `/opt/admin/backup/config.json` from a mode-0600 backup or use UI **Reset**; the API reads the file per request. Archived backups are safe to keep; retention deletes only matching old files inside the work dir/NAS.
- **Restore guide:** the NAS Backup Folder root contains `RESTORE_GUIDE.md` beside the backup archives (no credentials; excluded from retention). It lists backup file types, SHA-256 checks, temp-DB restore steps, code restore, and legacy fallback. The tested procedure and results are in §4.5.
- **Deploy/UI rollback:** redeploy the previous commit on `:8030` or `:80` using the commands in `docs/DEPLOYMENT.md` (`ROLLBACK_COMMIT`, `NO_PULL=1`). Remove backup bind mounts only after the timer is disabled. There is no Prisma migration to undo.
- **NAS cleanup:** check `mountpoint -q /mnt/nas-backup`. Unmount only a stale mount after stopping the scheduler (`sudo umount /mnt/nas-backup`). The job removes its temporary credential file on success and failure; verify no `ams-nas-*.cred` file remains if a run was killed.

#### 4.4 Legacy cron cutover (documented; not done)

**What the legacy DB cron is:** the old `glgadmin` user crontab job runs `scripts/server/backup-db.sh` at `0 20 * * *` (host timezone UTC, which is 02:30 Yangon). It writes a local PostgreSQL dump to `/opt/admin/backups/ams-prod_YYYY-MM-DD_HHMMSS.sql.gz`, keeps the newest 14 dumps (`KEEP_DAYS=14`), and has no code archive and no NAS copy. It is separate from the new systemd daily job at 02:00 Yangon. Do not use the root crontab; edit only the `glgadmin` crontab.

**When to cut over:** do not cut over now. Cut over only after the new scheduled runs pass and their NAS copies are verified. The safe order is:
1. Confirm the next scheduled new daily run on `2026-12-29 02:00 Yangon` shows Local `Success` and NAS `Success` in **Recent Backups**, with the new archive in `/opt/admin/backup/`.
2. Safest: also confirm the scheduled weekly run on `2027-01-03 03:00 Yangon` succeeds with local + NAS success.
3. On the chosen cutover day, disable the legacy DB cron before `02:30 Yangon` (for example after the `02:00` new daily run succeeds on `2026-12-29`, or on `2027-01-04` after the scheduled weekly passes). Run the commands below as `glgadmin` from any directory.

**Pre-check:**
```bash
systemctl is-active ams-backup-scheduler.timer
crontab -l
ls -lt /opt/admin/backups/ams-prod_*.sql.gz | head -5
```
Check that `ams-backup-scheduler.timer` is `active`, the new daily/weekly records show local + NAS success, and the legacy DB dump exists. Keep the old legacy files; do not delete `/opt/admin/backups`.

**Cutover steps (remove only the legacy DB cron line):**
```bash
# 1. Save the current crontab before changing it (mode 0600).
crontab -l | tee "$HOME/crontab-before-backup-cutover.txt"
chmod 600 "$HOME/crontab-before-backup-cutover.txt"

# 2. Remove only the backup-db.sh line. Keep uploads and watchdog.
crontab -l | grep -v 'scripts/server/backup-db.sh' | crontab -

# 3. Verify: DB line gone; uploads and watchdog still present.
crontab -l
```
Expected remaining crontab lines:
```cron
10 20 * * * mkdir -p /opt/admin/backups && cd /opt/admin && bash scripts/server/backup-uploads.sh >> /opt/admin/backups/backup.log 2>&1
*/2 * * * * /opt/admin/scripts/server/watchdog.sh
```
After the next `02:00 Yangon` run, verify:
```bash
crontab -l
systemctl is-active ams-backup-scheduler.timer
ls -lt /opt/admin/backups/ams-prod_*.sql.gz | head -5
```
Verify in **Recent Backups** that the new daily/weekly record has Local `Success` and NAS `Success`; verify the new archive exists in `/opt/admin/backup/`. Confirm no new `/opt/admin/backups/ams-prod_*.sql.gz` file appears after `02:30 Yangon`. Keep `backup-uploads.sh` (`10 20 * * *`), watchdog, and `/opt/admin/backups` unchanged; `/opt/admin/backups` stays excluded from code archives.

**Rollback (restore legacy DB cron only):**
```bash
# Restore the saved crontab snapshot.
crontab "$HOME/crontab-before-backup-cutover.txt"

# Verify all original lines are back.
crontab -l
```
If the snapshot file is unavailable, add back only the original DB line:
```bash
(crontab -l; echo '0 20 * * * mkdir -p /opt/admin/backups && cd /opt/admin && bash scripts/server/backup-db.sh >> /opt/admin/backups/backup.log 2>&1') | crontab -
crontab -l
```
Rollback does not need a deploy or schema change. It restores the legacy DB cron while leaving the new systemd scheduler and existing backup files in place; if the new scheduler must also be stopped, use the scheduler rollback in §4.3. Do not touch the uploads cron or watchdog in this rollback. Confirm the legacy script is present before expecting the next 02:30 Yangon run:
```bash
test -f /opt/admin/scripts/server/backup-db.sh && echo 'legacy DB script present'
```

Cutover was **not** performed on 2026-12-28; the legacy cron is still active.

#### 4.5 Production weekly restore test (2026-12-28, passed)

This test restored the Production weekly archive and its NAS copy into isolated temporary PostgreSQL databases. Production `ams-db-1` / `ams` database and legacy cron were not modified. The same procedure and results are stored in the NAS Backup Folder root as `RESTORE_GUIDE.md` (beside the archives); keep the guide free of credentials and update it with this section when the procedure changes.

**Inputs verified before restore:**
- Local archive: `/opt/admin/backup/ams-full-weekly-202653.tar.gz` (run id `741f45764103438d87916d16ec076776`, `24,209,806` bytes, SHA-256 `91629bbdea00785caed96b79f7ba0ce5a3a8f6fc1e175b6b75a54f546cb37d58`).
- NAS copy: same filename from `//192.168.100.250/AMS_Backup`, read through a temporary read-only `mount.cifs` session. The archive SHA-256 matched the local archive.
- `db/dump.sql` from both sources: `7,279,967` bytes, SHA-256 `59563071991e787eb4a072732093f2a1a2fadea18f732dfea393bf7cae11f6b2`.

**Procedure:**
1. Extract the local dump into a private temp directory (mode `0700`, files mode `0600`):
   ```bash
   export TMP="$(mktemp -d /tmp/ams-restore-weekly.XXXXXX)"
   umask 077
   docker run --rm -v /opt/admin/backup:/b:ro --entrypoint bash node:20-bookworm \
     -c 'tar -xOzf /b/ams-full-weekly-202653.tar.gz db/dump.sql' > "$TMP/local-dump.sql"
   ```
2. Read the NAS archive with a temporary read-only mount. Create a temporary credentials file with mode `0600` from `/opt/admin/backup/config.json` (never pass the password in argv or logs), mount with `mount.cifs "$UNC" "$MOUNT" -o "vers=3.0,ro,credentials=$CRED,file_mode=0600,dir_mode=0700"`, verify the archive SHA-256, extract `db/dump.sql` from the tar to `$TMP/nas-dump.sql` (mode `0600`), then unmount and remove the credentials file in a `finally` block.
3. Start an isolated temporary PostgreSQL container with the same image as Production, no network, and no published port:
   ```bash
   CONTAINER=ams-restore-pg-verify
   docker run -d --name "$CONTAINER" --network none \
     -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=postgres postgres:16-alpine
   until docker exec "$CONTAINER" pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done
   docker exec "$CONTAINER" createdb -U postgres restore_local
   docker exec "$CONTAINER" createdb -U postgres restore_nas
   ```
4. Restore each dump separately with `ON_ERROR_STOP=1`:
   ```bash
   docker exec -i "$CONTAINER" psql -U postgres -d restore_local -v ON_ERROR_STOP=1 -q < "$TMP/local-dump.sql"
   docker exec -i "$CONTAINER" psql -U postgres -d restore_nas -v ON_ERROR_STOP=1 -q < "$TMP/nas-dump.sql"
   ```
5. Compare both restored databases using `information_schema.tables`:
   - Base-table list excluding `pg_catalog` and `information_schema`.
   - Row counts for every base table (generate `SELECT 'schema.table', count(*) FROM "schema"."table";` for each table, run in both databases, then `diff`).
   - Count indexes, sequences, and views.
6. Clean up the temporary container, temp dumps, mount, and credentials file:
   ```bash
   docker rm -f "$CONTAINER"
   rm -rf "$TMP"
   ```

**Result:**
- Both restores exited `0` with `ON_ERROR_STOP=1` and no SQL errors (the only psql output was the dump's `set_config` row).
- Temporary server: PostgreSQL `16.16` (`postgres:16-alpine`).
- Tables: `111` in both databases; table lists identical.
- Row counts: all `111` tables identical; total rows `19,135`.
- Indexes: `310`; views: `1`; sequences: `0` in both databases.
- Cleanup verified: temp container removed, temp files removed, no NAS mount or temporary credential file remained. Production `ams-db-1` stayed healthy; legacy cron line count stayed `1` (untouched).
---

## 4. Open questions / confirmations needed

1. **Backup page read access:** APIs require auth for GET and SYSTEM_ADMIN for writes; sidebar item currently proposed SYSTEM_ADMIN only. Should ADMINISTRATION also see read-only?
2. **Uploads backup:** attached spec has DB / DB+Code only; keep existing uploads volume backup cron separate? Plan default: keep it. Should weekly archive also include uploads eventually?
3. **NAS details:** actual SMB share path(s) for preset chips, domain/workgroup, username, SMB protocol version, and whether host can mount via sudo/root. Credentials must be provided on server, not committed.
4. **`keep_local_copy=false` with NAS failure:** plan keeps local copy whenever NAS fails to protect data; confirm whether UI should warn that local copy was retained temporarily.
5. **Legacy DB cron:** retire `backup-db.sh` cron after new job passes tests, or keep both during a soak period? Plan default: retire after verification; keep `backup-uploads.sh`.

---

## 5. Testing checklist and local commands (for implementation later)

Backend/API:
- Login as SYSTEM_ADMIN and normal user; `GET /api/backup/config`, `/schedule`, `/history` as both; PATCH/POST writes as normal user → 403, as SYSTEM_ADMIN → success + audit row; password never appears in response/audit/log; empty password preserves existing; `smb://` input normalizes to UNC; presets come from config.
- `curl` schedule shape exact keys; invalid time/day/retention → 400; history returns ≤20 rows newest first with required fields + split deleted counters; statuses derive correctly (success/partial/failed); server previews use Asia/Yangon.
- `POST /api/backup/test-connection` with reachable/writable NAS → success + connected state; wrong path/credentials/unreachable → failure message red state; no password in logs.

Host job (with temp dirs/mocks in tests):
- Daily run archive: only `db/dump.sql` + `manifest.json`; weekly: `db/`, `code/`, `manifest.json`; manual naming; manifest/checksum valid.
- Exclude list tests: archive has no `/opt/admin/backup`, `/opt/admin/backups`, `node_modules`, `.git`, `*.log`, `tmp/`, `cache/`.
- FIFO/retention: create old+new matching files, verify oldest deleted first, recent successful never deleted, non-matching files untouched, `../` path rejected, deletion log lines written, count returned.
- NAS failure simulation: local backup success + `nas_status=failed`; verify upload checksum mismatch marks failure while local kept.
- Schedule tests: Yangon time boundary, daily/weekly due detection, disabled schedule skipped, no duplicate same-day run, next-run/cron previews for defaults `02:00` / Sunday `03:00`.

Frontend:
- `cd frontend && npx tsc --noEmit && npm run build`.
- Browser manual: `/backup-nas` tabs/status bar live update (success/failure), config password blank/masked behavior, preset + `smb://` normalization, exclude chips include `/opt/admin/backups`, schedule dirty sticky bar/Ctrl+S/server Yangon previews, history last 20 + skeleton + Deleted old breakdown + size/status consistency, sidebar only Backup & NAS under System; existing Dashboard/topbar/routes unchanged.

Systemd/timer:
- `systemd-analyze verify scripts/server/systemd/ams-backup-scheduler.service scripts/server/systemd/ams-backup-scheduler.timer`; enable on test host, verify tick logs and queue latency; verify no password in `journalctl`.

---

## 6. Scope guardrails

- No code changes until this plan is accepted.
- Do not modify unrelated files, existing Dashboard cards, notification bell, sidebar groups, auth mechanism, or existing uploads backup scripts.
- Do not add a new CSS framework or new backend framework; host job uses Python stdlib + system tools (`pg_dump`/`docker`, `tar`, `mount.cifs`).
- Never log DB/NAS passwords; never pass passwords in command-line arguments; never delete outside `/opt/admin/backup` or the configured NAS root.
- Existing dirty/untracked docs and scripts on server must remain untouched. This plan creates one new doc only.
