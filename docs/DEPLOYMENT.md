# AMS — Development & Deployment Guide

> Last updated: **2026-11-30 — MIGRATION to 192.168.100.117** (see §1b)
> Verified on: ams (192.168.100.117, Ubuntu 26.04.1 LTS VM, Docker 29.1.3, Compose v2.40.3)

## 1. Servers & topology

**There is ONE server today** — a VM. The plan: develop/test/stage here, and when
everything is finished, deploy the same code to a **physical server** (§8).

| | Current VM (dev + test + prod-as-VM) | Future physical server |
|---|---|---|
| IP | `192.168.100.117` (ams) | TBD — provision with §8 |
| OS | Ubuntu 26.04.1 LTS | Ubuntu 22.04 (recommended) |
| User | `glgadmin` | `glgadmin` (or any sudo user) |
| Roles | **Development + Testing + Production (VM)** | Production only |
| SSH | ✅ key-based (§3) | set up by `provision-new-server.sh` |

**Code is always deploy-ready**: everything needed to rebuild any environment
lives in git (GitHub `salaithantzawwin1/admin`, branch `main`) + the `.env.*`
secrets that live only on servers (never in git).

## 1b. ⭐ ENVIRONMENT DESIGNATION — which URL is which (READ THIS FIRST)

> **Effective 2026-09-25 (user decision) — this reverses the old policy.**
> Both stacks run side by side on 117 from the same checkout:
>
> | | URL | Compose project | Env label in header | Data |
> |---|---|---|---|---|
> | **PRODUCTION** | **`http://192.168.100.117/` (port 80, no port in URL)** | `ams` (`compose.prod.yaml` + `.env.prod`) | **Production** | **REAL data** — `ams_db_data`, `ams_uploads_data` |
> | **TESTING** | **`http://192.168.100.117:8030`** | `ams-test` (`compose.test.yaml` + `.env.test`) | **Testing** | disposable/reseedable — `ams-test_db_data`, `ams-test_uploads_data` |
>
> - **Users work in `http://192.168.100.117/` — that is PRODUCTION now.** Treat its
>   data as live: no destructive experiments, cleanup scripts must target `:8030`.
> - Testing (`:8030`) is where new code is verified first; deploy to `:80` after.
> - The header badge in the UI shows which environment you are on
>   (`Production` on :80, `Testing` on :8030 — injected via `VITE_ENV_LABEL`).
> - **Old `ams-prod` project (`:3080`/`:3010`) is retired** — its data volumes
>   (`ams-prod_db_data`) were empty; the real production data always lived in
>   `ams_db_data`, which the new `:80` production stack reuses. Nothing was lost.
> - Old `:8080` and `:3080`/`:3010` mappings are gone — update bookmarks.

### Current stacks on 192.168.100.117

| Stack | Project | Compose files | UI | Backend (loopback) | Data volumes | Status |
|---|---|---|---|---|---|---|
| **Production** | `ams` | `compose.yaml` + `compose.prod.yaml` + `.env.prod` | **`:80`** | `127.0.0.1:3000` | `ams_db_data`, `ams_uploads_data` (real data) | **RUNNING** |
| **Testing** | `ams-test` | `compose.yaml` + `compose.test.yaml` + `.env.test` | **`:8030`** | `127.0.0.1:3011` | `ams-test_db_data`, `ams-test_uploads_data` | **RUNNING** |
| (retired) | `ams-prod` | — | ~~`:3080`~~ | ~~`:3010`~~ | `ams-prod_*` (empty) | stopped — volumes kept for now, safe to delete |

## 2. Files live on the server only — there is no Samba share on 117

`\\192.168.100.117\admin` **does not exist**: `smbd` is not installed on this host
(`ss -ltn` shows no `:445`/`:139`, there is no `/etc/samba/smb.conf`). The share — and the
old `Y:` drive — only ever lived on the retired `192.168.100.110` host.

> ⚠️ **2026-12-01 — a desktop mapping that still points at `.110` is the usual cause of
> "the server went idle / no network".** Windows keeps retrying `\\192.168.100.110\admin`
> and every Explorer/app touch of that drive letter blocks for ~30 s before it fails, while
> the server itself answers in milliseconds. Symptom check: `net use` shows the mapping as
> `Reconnecting`/`Disconnected` to `.110`, and `ping 192.168.100.110` loses 100 %.
> Remove it once: `net use Z: /delete` (if that answers *"System error 85, the local device
> name is already in use"*, use PowerShell `Remove-SmbMapping -LocalPath Z: -Force`).
> Removed on the dev PC on 2026-12-01. Want a drive letter again? Install Samba on 117,
> add a share to `/etc/samba/smb.conf`, then map to `\\192.168.100.117\admin`.

Consequences:
- **One copy of the files**: `/opt/admin` on the server. Editing on Windows means
  uploading (`pscp`/`scp`/`git`), not "saving to Y:".
- Build/run must happen on the server (the host has no node — only inside Docker).
- The git repo lives on the server; do `git status`/`commit` from an SSH shell.

## 3. SSH access

- Key auth installed for `glgadmin@192.168.100.117` (ed25519 `codebuff@ams-dev`,
  Windows dev machine): `ssh glgadmin@192.168.100.117` — no password.
- PuTTY `plink` available on the Windows machine as a fallback.
- Hardening recommendation: switch the server to key-only auth (`sshd_config`:
  `PasswordAuthentication no`) and change the shared password.
- **The server password must never be committed** — pass it via env var to
  scripts (`PW='...' bash scripts/server/bootstrap-server.sh`).

## 3b. RBAC checklist — when adding a NEW module (mandatory)

Every new backend module MUST be RBAC-gated; every new capability MUST appear in
the Permission Matrix (`/rbac`). Do not hard-code role names — add permission codes.

1. **Add code(s) to the catalog** — `backend/src/auth/permissions.ts`:
   `<module>.read` (view) and `<module>.manage` (administer) are the conventions
   (e.g. `employees.read`, `employees.manage`, `departments.manage`, `fleet.types.manage`).
2. **Enforce on endpoints** — in the module's controller:
   `@RequirePermissions(PERMISSIONS.MODULE_MANAGE)` for writes; for list endpoints
   use `@AnyPermission([ORG_READ], [MODULE_READ])`-style OR-gates so either the
   full org view or the module-specific read grants access. Service-level checks
   use `PermissionsService.userHas(userId, code)`.
3. **Notification broadcasts** — never query `role: { name: 'ADMINISTRATION' }`.
   Use `permissions.usersWithPermissions(['<module>.manage'])` (ACTIVE users only).
4. **Default grants** — add the code to `DEFAULT_GRANTS` in
   `backend/src/auth/permissions-seed.ts` for the roles that should have it
   (boot seed only fills codes a role never had — matrix edits survive).
5. **Frontend** — sidebar entry in `Layout.tsx` with
   `hasPermission('<module>.read')`; hide action buttons with
   `hasPermission('<module>.manage')`; add friendly labels + group in
   `frontend/src/pages/RbacMatrix.tsx` (PERM_LABELS + GROUPS).
6. **Verify** — matrix shows the new code sorted A→Z; 403 without grant,
   200/201 with; E2E script under `scripts/server/verify-rbac.sh` conventions.

Existing RBAC-native examples: departments (read/manage), employees (read/manage),
announcement album/ack flows, fleet types, meeting-room facilities.

### UI conventions (mandatory — kept this way app-wide)

- **No native browser popups.** `window.confirm`, `window.alert`, `window.prompt`
  are banned — they render as "192.168.100.117 says …" native dialogs that cannot
  be styled and break the app's look. Use the in-app components instead:
  - `<ConfirmDialog>` (`frontend/src/components/ConfirmDialog.tsx`) — confirm a
    destructive action; supports `variant="danger"`, a `withNote` textarea
    (replaces window.prompt), and it **stays open on error** showing the failure
    inside (rethrow from `onConfirm`).
  - `toast('Saved')` (`frontend/src/components/Toast.tsx`) — success/info/error
    feedback after actions.
- **Permission Matrix sorting** — the backend serves the catalog A→Z
  (`/auth/permissions/matrix` returns `[...ALL_PERMISSION_CODES].sort()`), and the
  matrix page sorts rows within each group again. If a new permission appears
  unsorted in the UI, hard-refresh (Ctrl+Shift+R) first — stale JS bundles
  predate the sort; nginx now sends `index.html` with no-cache so future deploys
  update automatically.
- A build that fails these conventions should not ship — grep for
  `window.confirm|window.prompt|window.alert` in `frontend/src` before committing
  UI work; only comments may match.
- **Tabs and sub-tabs live in the URL as query params (mandatory).** Any page
  with tabs — and any nested sub-tab set — must keep its state in the URL so
  refresh, back/forward, bookmarks, and shared links land on the exact view:
  - top-level tab: `?tab=<key>` (e.g. `/inventory?tab=management`, `/inventory?tab=purchases`,
    `/meeting-rooms?tab=setup`)
  - second-level sub-tab: add `&sub=<key>` (e.g. Inventory Management:
    `/inventory?tab=management&sub=queue` · `&sub=restock` · `&sub=alerts` ·
    `&sub=reorder` · `&sub=items`)
  - the default tab/sub-tab stays parameterless (`/inventory` = catalog,
    `?tab=management` = To-issue queue)
  - switching tabs uses `setSearchParams(..., { replace: false })` so browser
    Back walks the tab history
  - when adding a new tabbed page, follow the existing pattern
    (`useSearchParams` → read param → validate against the known keys →
    fallback to default); do NOT keep tab state in bare `useState`

## 3c. Ferry trips — driver-initiated runs (fleet ops)

A driver opens a ferry run from Telegram, not from the web: `/ferry` → pick a free
car → dashboard photo + kilo; the same `/ferry` later closes it with the return
photo + kilo. Administration never approves a run — it can only correct one
(wrong car, wrong kilo, cancel) from **Fleet → ⛴ Ferry trips** inside 30 days, and
every correction is audited. The list has its own sidebar entry too (permission
`ferry.manage`; there is no driver-side permission — the chat binding is the
driver's authorisation).

- **Two runs a day** (morning pick-up, evening drop-off) are two rows, and the
  morning and the evening may have a **different driver and car**; the table
  labels the pair `run 1/2` and the monthly usage report counts both.
- **Notifications** (spec: `docs/FERRY_TRIP_PLAN.md` §11): one Administration card
  when a start completes, one when a start stalls for 15 minutes (07:00–19:00
  Yangon only), a driver reminder for a half-finished capture, a 12 h driver nudge
  when the return reading is still missing (`returnNudgeAt`), a 24 h auto-cancel of
  an unfinished start, and the 17:40 digest — the digest creates no bell rows.
- **Evidence**: photos live under `UPLOAD_PATH/ferry/`, so the nightly
  `backup-uploads.sh` and the `/api/health → uploads` boot guard cover them.
- The `ferry_trips` migration applies itself on container start, like every other
  migration (`backend/Dockerfile` runs `prisma migrate deploy`).

## 4. Git workflow

- Remote: `https://github.com/salaithantzawwin1/admin.git` (branch `main`)
- Identity (repo-local): `salaithantzawwin1` / `salaithantzawwin1@users.noreply.github.com`
- **Secrets are never committed**: `.env.test`, `.env.prod`, `.env` are gitignored;
  only `env/*.example` templates are in the repo.

First-time on a fresh clone/checkout:
```bash
git config --global --add safe.directory /opt/admin   # if "dubious ownership" error
cp env/.env.test.example .env.test                     # then edit secrets (server only)
```

Daily flow:
```bash
# edit files (Y: drive or any editor)
git add <files> && git commit -m "..." && git push
```

## 5. Deploy — Testing (`:8030`, project `ams-test`)

```bash
cd /opt/admin
bash scripts/server/deploy-testing.sh        # pull + rebuild + night gate + up + health check
# NO_PULL=1 bash scripts/server/deploy-testing.sh   # deploy local edits without pulling
# NIGHT_HOUR=23:30 bash scripts/server/deploy-testing.sh   # night gate at another hour
# NIGHT_HOUR=skip  bash scripts/server/deploy-testing.sh   # skip the night gate (say why)
```

- Step order: `2 build` → `2b night gate` → `2c up` → `2d uploads guard` → health →
  build provenance → SSE check.
- Step 2b is the **night gate** (`scripts/server/night-gate.sh`): the whole test suite
  runs once with the clock at **03:00 Yangon** (`backend/test/run-hours.js`) inside the
  image just built. A test that passes in the afternoon and fails at night stops the
  deploy **before** `up`, so `:8030` keeps the previous build.
- The gate also stops the deploy when the image's `BUILD_COMMIT` is not this checkout,
  so it never runs against an old build.
- `NIGHT_HOUR=skip` skips the gate for one deploy. Use it only when you understand the
  red test, and tell the team why.
- `--build` needed when code changed; plain `up -d` suffices for port/env-only changes.
- Migrations + seed run automatically on backend start (idempotent).
- Health: `curl -s http://127.0.0.1:3011/api/health` → `{"status":"ok","db":"up","env":"testing"}`
- UI: **`http://192.168.100.117:8030`** — header badge shows **Testing**.
- Browser needs **Ctrl+Shift+R** after a frontend deploy (cached old bundle).
- Testing containers: `ams-test-backend-1`, `ams-test-db-1`, `ams-test-frontend-1`
  (server scripts under `scripts/server/` target these for testing operations).

## 5b. "It looks idle / the network is gone" — triage, and the watchdog

Ask the server before believing the browser:

```bash
curl -s -o /dev/null -w 'prod %{http_code} %{time_total}s\n' http://127.0.0.1/api/health
curl -s -o /dev/null -w 'test %{http_code} %{time_total}s\n' http://127.0.0.1:8030/api/health
docker ps --format '{{.Names}} {{.Status}}'
uptime; free -h; df -h /
```

A desk report of a frozen app is usually not the server. The two repeats so far:
a **stale browser tab** after a deploy (hard reload: `Ctrl+Shift+R`; index.html is
`no-cache` so a reload picks the new bundle), and a **dead SMB mapping** on the desk PC
(§2 — remove the `.110` drive).

**Self-healing:** `scripts/server/watchdog.sh` runs from `crontab` every 2 minutes:

```bash
crontab -l | grep -v 'scripts/server/watchdog.sh' | \
  { cat; echo '*/2 * * * * /opt/admin/scripts/server/watchdog.sh'; } | crontab -
```

It probes both stacks' own `/api/health`, and when one fails it restarts **only that
stack's** backend + frontend, waits, re-probes and writes `~/watchdog.log`
(`test recovered`, `prod STILL DOWN after restart — needs a human`). A 10-minute
per-stack cooldown stops a crash loop from being restarted every 2 minutes; the cooldown
state is cleared as soon as a restart actually holds. Exit code is non-zero when a stack
was still down at the end.

**Deploy lock (2026-12-31):** the deploy scripts and watchdog share a per-stack `flock`
lock so watchdog cannot restart a stack while its deploy is recreating containers.

- Lock files: `/tmp/ams-deploy-prod.lock` (Production) and `/tmp/ams-deploy-test.lock`
  (Testing). `AMS_DEPLOY_LOCK_DIR` overrides the directory for isolated tests.
- `deploy-prod.sh` and `deploy-testing.sh` take an exclusive lock (`flock -w 45 9`)
  before pull/build/up and hold it until the script exits. If the lock is still busy
  after 45s, they exit 1 before pull/build/restart.
- `watchdog.sh` tries the same lock non-blockingly (`flock -n 9`) for each stack. If it
  is held, watchdog logs `<stack> deploy or watchdog operation in progress — watchdog skip`
  in `~/watchdog.log` and does not probe or restart that stack. The other stack and the
  normal healthy/failure/cooldown logic are unchanged.
- Keep the watchdog cron enabled during deploys; run the deploy scripts as usual. A
  manual `docker compose up -d` outside the scripts does not take this lock.

## 5c. "Ping is gone in the morning" - the box stops dead

2026-12-01, twice (02:20 and 07:31 UTC): journald stops in the middle of a routine
timer, `journalctl --list-boots` shows a brand-new boot a few minutes later, and there is
**no** `Reached target Power-Off`, no `systemd-shutdown`, no `vmcore-dmesg.txt` in
`/var/crash` (kdump is active). That is a hard, non-graceful stop: either the supply dropped or the board cut
itself off. It is not a hang that logged, and not a reboot - the last clean shutdown on
this host was 2026-11-30 05:51.

A third stop the same day (09:41:38 UTC, in the middle of an SSH session that was only
running read-only checks) carries the identical signature: journal ends, no shutdown
sequence, fresh boot id at 09:44:29. Three abrupt stops in one day, one of them while the
box was idle, is not a scheduled power cut - treat it as the hardware (PSU/thermal), and
watch it with the hardware watchdog instead of trusting it.

The BIOS then keeps the ASUS PRIME H610M-CS D4 **off** after any of these, so the machine
sits dark until somebody presses the power button. Fixes, in order of value:

1. **BIOS -> Advanced -> APM Configuration**
   - `Restore AC Power Loss` = **Power On**  (the actual fix: it boots itself)
   - `Power On By PCI-E` = **Enabled**       (Wake-on-LAN from S5)
   - `ErP Ready` = **Disabled**              (otherwise the NIC has no power in S5)
   - `Power On By RTC` = Enabled, if a fixed daily auto-boot is wanted as well
2. **A small UPS** (600-800 VA is plenty). A cut is what killed it, and a UPS also keeps
   the Postgres volume from an unclean stop.
3. **Wake-on-LAN from the desk PC** - `tools/wake-ams.ps1` in the repo, scheduled task
   `AMS AutoWake` every 5 minutes (ping, re-ping after 20 s, then magic packet, log in
   `%LOCALAPPDATA%\AMSwake\wake.log`). It only helps once (1) is done **and** the NIC is
   armed, which needs root:

```bash
sudo bash scripts/server/enable-wol.sh --apply   # dry run without --apply
cat /sys/class/net/enp2s0/device/power/wakeup    # want: enabled (it said "disabled")
```

That script arms it now with `ethtool -s enp2s0 wol g` and makes it survive boots with
`/etc/systemd/network/10-wol.link` (`[Link] WakeOnLan=magic`). It deliberately does **not**
touch netplan: `/etc/netplan/00-installer-config.yaml` is `0600 root`, and a YAML typo
there takes the network - and the SSH session - with it. Rehearse the file it writes with
`LINK_DIR=/tmp/np bash scripts/server/enable-wol.sh --simulate`.

Telling the three failure modes apart from the journal:

| what the log shows | what happened | what to do |
|---|---|---|
| routine timer, then nothing; new boot id minutes later | **power cut** | BIOS `Restore AC Power Loss = Power On`, UPS |
| `Reached target reboot.target` / `systemd-shutdown` | clean stop or reboot | find who ran it (`last -x`, `journalctl -b -1`) |
| `vmcore-dmesg.txt` under `/var/crash/` | kernel panic | read the vmcore, then RAM/driver/kernel |

## 5d. Backups - what exists, and the gap

`crontab` on the server, daily:

```bash
0 20 * * *  bash scripts/server/backup-db.sh       >> backups/backup.log
10 20 * * * bash scripts/server/backup-uploads.sh  >> backups/backup.log
```

State verified on 2026-12-01 (`python3 scripts/server/check-db-health.py`):

- newest DB dump `backups/ams-prod_2026-11-30_200001.sql.gz` - gzip intact, 80
  `CREATE TABLE` + 80 `COPY` blocks, every table present
- newest uploads archive `backups/ams-uploads_2026-11-30_201001.tgz` - 35 files, `tar -t`
  clean
- both databases read page-for-page with no error (`pg_dump` full read: prod 3.1 MB,
  test 0.2 MB); both came back from the crash with `redo done` and no corruption marker

The gaps, in order of risk:

1. **No offsite copy.** `backups/` lives on the same disk as the database - one dead disk
   or one bad `rm` loses both. Copy the nightly files somewhere else (another PC's share,
   a USB disk, `rclone` to any cloud), then delete local ones older than a week.
2. **Up to 24 h of loss.** The last dump predates any incident that happens during the
   day; the two 2026-12-01 stops lost nothing only because Postgres replays its WAL on
   boot (it recovered to the last committed transaction).
3. **Never restored.** Integrity is checked, a real restore is not. Do one now and then:
   `zcat backups/<dump>.sql.gz | docker exec -i ams-test-db-1 psql -U <user> -d ams` and
   look at the app on `:8030`.

### 5e. Backup & NAS (Phase 4; installed 2026-12-28, legacy cron still active)

The new Backup & NAS host engine and UI are installed without cutting over the legacy DB cron. Full install/rollback and UI steps are in `docs/SERVER_MONITOR_BACKUP_NAS_PLAN.md` (§Phase 4).

- Host prerequisites: `cifs-utils` (`/usr/sbin/mount.cifs`), dirs `/opt/admin/backup` (prod) and `/opt/admin/backup-test` (`:8030`), mode 0700 owned by `glgadmin`.
- Compose bind mounts: prod `./backup:/opt/admin/backup`; test `./backup-test:/opt/admin/backup`; backend env `BACKUP_WORK_DIR=/opt/admin/backup`. Never mount host `/opt/admin` or the Docker socket into the backend.
- Scheduler: `ams-backup-scheduler.timer` is enabled and active on the host. It runs `scripts/server/backup-job.py --tick` as root every 10 seconds with `flock`; env `BACKUP_WORK_DIR=/opt/admin/backup`, `BACKUP_PROJECT_ROOT=/opt/admin`, `BACKUP_ENV_FILE=/opt/admin/.env.prod`. Check `journalctl -u ams-backup-scheduler.service` and `/opt/admin/backup/backup.log`.
- Files written by the root service are root-owned 0600. The backend container runs as root and reads them. Do not `chmod 0644`.
- Restore guide: the NAS Backup Folder root contains `RESTORE_GUIDE.md` beside the backup archives (no credentials; excluded from retention). It covers backup file types, SHA-256 checks, temp-DB restore, code restore, and legacy fallback. Full procedure and 2026-12-28 weekly restore results are in `docs/SERVER_MONITOR_BACKUP_NAS_PLAN.md` §4.5; cutover and rollback steps are in §4.4.
- UI: `SYSTEM_ADMIN` → **System → Backup & NAS** (`/backup-nas`). Enter share path/preset, username, password, domain, mount point → **Save Configuration** → **Test Connection**. The password input starts empty; saved state shows `•••••••• (saved)`; empty on a later save keeps the stored password. Test Connection uses the saved config and the host queue; wait up to about 18 seconds.
- `:8030` test stack uses `/opt/admin/backup-test`, which the production timer does not process. Dedicated units `scripts/server/systemd/ams-backup-scheduler-test.{service,timer}` run as root every 5 seconds with `BACKUP_WORK_DIR=/opt/admin/backup-test`, `BACKUP_ENV_FILE=/opt/admin/.env.test`, and `BACKUP_DB_CONTAINER=ams-test-db-1`.
  ```bash
  sudo cp scripts/server/systemd/ams-backup-scheduler-test.{service,timer} /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now ams-backup-scheduler-test.timer
  ```
  Keep test `schedule.daily.enabled` and `schedule.weekly.enabled` false in `/opt/admin/backup-test/config.json` so `:8030` runs no automatic backups; the test timer only processes queue requests. Never point the test UI at `/opt/admin/backup`. Rollback: `sudo systemctl disable --now ams-backup-scheduler-test.timer`.
- Rollback: `sudo systemctl disable --now ams-backup-scheduler.timer`; test stack: `sudo systemctl disable --now ams-backup-scheduler-test.timer`; keep/re-enable legacy DB cron `0 20 * * * ... backup-db.sh`; keep uploads cron and watchdog; no schema migration. Deploy/UI rollback uses the previous commit per §5/§6.
- Legacy cron state (2026-12-28): DB cron `0 20 * * *`, uploads cron `10 20 * * *`, watchdog `*/2` are still untouched. Cutover is not done. Do not disable the legacy DB cron until daily/weekly/NAS/retention tests pass.

## 6. Deploy — Production (`:80`, project `ams`)

```bash
cd /opt/admin
ROLLBACK_COMMIT=<sha> bash scripts/server/deploy-prod.sh           # pull + build + night gate + up + health
ROLLBACK_COMMIT=<sha> REBUILD=0 bash scripts/server/deploy-prod.sh # up without rebuild
# equivalent manual command:
docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod up -d --build
```

- Health: `curl -s http://127.0.0.1:3000/api/health` → `{"status":"ok","env":"production","db":"up"}`
- UI: **`http://192.168.100.117/`** (plain port 80) — header badge shows **Production**.
- **This is the live-data stack** — migrations run automatically on boot; matrix
  edits here are the authoritative RBAC state (deny-memory protects them).
- Step order: `2 build` → `2b night gate` → `2c up` → `2d uploads guard` → health →
  build provenance → SSE check.
- Step 2b runs the whole test suite at **03:00 Yangon** inside the image just built
  (`scripts/server/night-gate.sh`, `backend/test/run-hours.js`). A red suite stops the
  deploy **before** `up`, so `:80` keeps the previous build.
- `ROLLBACK_COMMIT=<sha> NIGHT_HOUR=23:30 bash scripts/server/deploy-prod.sh` — gate at another hour;
  `ROLLBACK_COMMIT=<sha> NIGHT_HOUR=skip bash scripts/server/deploy-prod.sh` — skip the gate for one deploy.
  Use it only when you understand the red test, and tell the team why.
- `REBUILD=0` reuses the images already on the host; the gate then runs on those and
  prints `GATE_ALLOW_STALE=1`, because their `node_modules` are not this checkout's.
- Production containers: `ams-backend-1`, `ams-db-1`, `ams-frontend-1`.
- Deploy lock: `deploy-prod.sh` holds `/tmp/ams-deploy-prod.lock` from start to exit, so
  the 2-minute watchdog skips Production during the deploy instead of racing `up -d`
  (see §5b). `deploy-testing.sh` uses `/tmp/ams-deploy-test.lock` the same way.
- Deploy order: verify on testing (`:8030`) first, then deploy prod (`:80`).
- Before every deploy, record the current known-good production commit. Read the running backend build stamp first:
  `docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod exec -T backend cat /app/dist/BUILD_COMMIT`.
  Write that commit, the date/time and the deploy log path in the deploy notes. For a deploy with a migration, take
  fresh database and uploads backups first (`scripts/server/backup-db.sh`, `scripts/server/backup-uploads.sh`).

### Rollback A — code rollback to the previous known-good commit

Use Rollback A when a production deploy fails after `up`, when health, build provenance or SSE is red, or when the
UI/API breaks and the database change is additive (new tables/columns only). Keep the new schema: old code runs on it.
Do not restore the database unless data is corrupt or the migration is not compatible with old code.

```bash
cd /opt/admin
git checkout <previous-known-good-commit>     # the commit recorded before deploy
git rev-parse HEAD                             # confirm the rollback commit
ROLLBACK_COMMIT=<previous-known-good-commit> NO_PULL=1 bash scripts/server/deploy-prod.sh
# rebuild + gate + up + health checks (ROLLBACK_COMMIT is required by deploy-prod.sh)
# verify health, build provenance (must show <previous-known-good-commit>), SSE and the affected flow
git checkout main                              # return the checkout to main after rollback
```

- If the deploy stops before `up` (build failure or red night gate), `:80` still runs the old build. Fix the cause
  or stop; no rollback is needed.
- For a migration or data problem, restore the pre-deploy database backup with `scripts/server/restore-db.sh`
  (and the uploads backup if needed) before bringing the old build up.
- Record why Rollback A ran and the verification result in the deploy notes.

## 7. Ports cheat-sheet (current VM)

| Port | Bound | What |
|---|---|---|
| 80 | `0.0.0.0` (ams frontend) | **PRODUCTION UI** — `http://192.168.100.117/` (header badge: Production) |
| 3000 | `127.0.0.1` (ams backend) | Production API — internal only (nginx proxies `/api/`) |
| 8030 | `0.0.0.0` (ams-test frontend) | **TESTING UI** — `http://192.168.100.117:8030` (header badge: Testing) |
| 3011 | `127.0.0.1` (ams-test backend) | Testing API — internal only |
| ~~3080 / 3010~~ | — | retired (old ams-prod stack) |
| 5432 | docker networks only | postgres (never published) |

## 8. Future physical server — ready-to-deploy playbook

The codebase is deployment-agnostic. When the physical server is ready:

### 8.1 One-command provisioning

From the Windows dev machine (Git Bash):
```bash
NEW_HOST=<new-server-ip> NEW_USER=glgadmin PW='<initial password>' \
  bash scripts/server/provision-new-server.sh
# add PROVISION_DEPLOY=1 to also build & start the stack immediately
# add SETUP_ENV=prod for the production stack (UI :80) instead of testing (:8030)
```
The script: installs Docker + Compose, installs the SSH key, checks out
`/opt/admin` from GitHub, creates `.env.<env>` from the template, and
(optionally) builds + starts + health-checks.

### 8.2 Manual steps (what the script automates)

1. Ubuntu 22.04 + sudo user, SSH reachable.
2. Docker: `bash scripts/server/bootstrap-server.sh` (PW via env var).
3. Key: append dev machine's `~/.ssh/id_ed25519.pub` to the server's
   `~/.glgadmin/authorized_keys` (i.e. `~/.ssh/authorized_keys`).
4. Checkout:
   ```bash
   sudo mkdir -p /opt/admin && sudo chown $USER /opt/admin
   cd /opt/admin
   git init -b main && git remote add origin https://github.com/salaithantzawwin1/admin.git
   git fetch origin main && git checkout -f main
   git config --global --add safe.directory /opt/admin
   ```
5. Secrets: `cp env/.env.prod.example .env.prod && nano .env.prod`
   — **use fresh, different POSTGRES_PASSWORD / JWT_SECRET / SEED_PASSWORD than 117!**
6. Start (prod): `docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod up -d --build`
   → UI on `:80`, backend on loopback `:3000`.
7. Verify: `curl http://localhost:3000/api/health` and open `http://<ip>/`.

### 8.3 Migrating real data from the VM (when going live)

```bash
# on 117 — dump PRODUCTION data (project ams, UI :80)
docker exec ams-db-1 pg_dump -U ams ams > ams-prod-$(date +%F).sql
docker run --rm -v ams_uploads_data:/data -v $PWD:/backup alpine \
  tar czf /backup/uploads-$(date +%F).tgz -C /data .

# on the new server — restore
docker exec -i ams-db-1 psql -U ams ams < ams-prod-<date>.sql
docker run --rm -v ams_uploads_data:/data -v $PWD:/backup alpine \
  tar xzf /backup/uploads-<date>.tgz -C /data
```
(Compose file references `POSTGRES_DB`/`POSTGRES_USER` — adjust `-U ams ams` if
your `.env.prod` differs. Keep the dumps OFF git.)

### 8.4 Cutover checklist

- [ ] New server provisioned (§8.1/§8.2), health OK
- [ ] Fresh secrets set (not reused from 117)
- [ ] Data migrated (§8.3) + spot-check: users, requests, inventory balances
- [ ] DNS/hosts/clients pointed at the new IP
- [ ] Backups scheduled on the new server
- [ ] Old host (110): production stack stopped (done 2026-11-30); its testing stack optional
  (`docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod down`)

## 9. Health & logs

```bash
cd /opt/admin
# TESTING (project ams-test — UI :8030)
docker compose -f compose.yaml -f compose.test.yaml --env-file .env.test ps
docker compose -f compose.yaml -f compose.test.yaml --env-file .env.test logs -f backend
curl -s http://127.0.0.1:3011/api/health && curl -s http://127.0.0.1:3011/api/docs  # Swagger (server-local)
# PRODUCTION (project ams — UI :80)
docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod ps
docker compose -f compose.yaml -f compose.prod.yaml --env-file .env.prod logs -f backend
curl -s http://127.0.0.1:3000/api/health
```

## 10. Seeded users (Phase 1, password = SEED_PASSWORD)

| Username | Role |
|---|---|
| sysadmin | SYSTEM_ADMIN |
| admin1 | ADMINISTRATION |
| head1 | DEPARTMENT_HEAD |
| manager1 | MANAGEMENT |
| employee1 | EMPLOYEE |

## 11. Troubleshooting notes

- **Backend `P1000 Authentication failed` after changing `POSTGRES_PASSWORD`:**
  `POSTGRES_PASSWORD` only applies when the data volume is FIRST initialized — on an
  existing volume the `ams` role keeps its original password, so a changed env file
  breaks the backend's `DATABASE_URL` (crash loop). Fix with the one-shot script:
  `bash scripts/server/fix-db-password.sh ams-db-1` (or `ams-test-db-1`), which
  runs `ALTER USER ams WITH PASSWORD '<env value>'` over the container's local
  socket. (Hit for real on 2026-09-25 during the :80/:8030 swap.)
- **Prisma on alpine:** OpenSSL detection is broken here and picks 1.1 engines → runtime
  crash. Fix: backend uses `node:20-bookworm` (Debian, OpenSSL 3). Do not switch to alpine.
- **Server network:** only HTTPS to npm/Docker Hub allowed; `deb.debian.org`,
  `dl-cdn.alpinelinux.org`, plain HTTP:80 blocked → avoid apt at build time.
- **git on SMB:** "dubious ownership" → `git config --global --add safe.directory /opt/admin`
  (server) or the `%(prefix)///192.168.100.117/admin/` form (Windows Git Bash).
- **Seed/migrate** run automatically on every backend container start (idempotent).
- **Hard refresh** the browser after frontend deploys.

## 12. Recent decisions log

- 2026-12-01 — **Ferry trips shipped end to end** (P0–P7, P9): `/ferry` in the bot,
  audited corrections + CSV export in Fleet → Ferry trips (now a sidebar entry),
  the stall card, the 17:40 digest, the 12 h return nudge and ferry km in the
  monthly usage report. Migration `20261201150000_ferry_return_nudge` applied on
  both databases; prod `/build.txt` = `4bb5e30`. Open: the two-driver scripted e2e
  (P8). Plan and evidence: `docs/FERRY_TRIP_PLAN.md`.
- 2026-09-25 — **ENVIRONMENT REDESIGNATION (user decision)**: PRODUCTION is now
  the plain `http://192.168.100.117/` (`:80`, project `ams`, real data in
  `ams_db_data`); TESTING moved to `http://192.168.100.117:8030` (new project
  `ams-test`, backend loopback `:3011`). The old `ams-prod` project (`:3080`)
  is retired — its DB was empty; the real data always lived in `ams_db_data`,
  which the `:80` production stack reuses. The UI header now shows a
  Production/Testing badge injected at build time (`VITE_ENV_LABEL`). All
  server scripts updated: testing scripts target `ams-test-*` containers and
  `:3011`; production/probe scripts target `ams-db-1`/`ams-backend-1` and `:3000`.
  Deploy testing first, then production.
- 2026-09-25 — RBAC hardening landed on both stacks: deny-memory
  (`role_permissions_denied`, migration 34) so matrix revocations survive
  restarts; `/org/employees` + `/org/departments` gated by dedicated
  `employees.read`/`departments.read` (migration 35); suppliers reads gated by
  `suppliers.read` only; unit tests in `backend/test/rbac-deny-memory.test.ts` (21 cases).

- 2026-09-24 — **added `scripts/server/deploy-testing.sh`** after the CarPanel React #310
  crash survived a manual deploy: a stale checkout (no `git pull`) silently re-deploys old
  bugs. The script pulls, rebuilds, health-checks and warns when a frontend change did NOT
  change the served bundle hash; `deploy-prod.sh` got the same pull-first pre-flight.
- 2026-09-24 — **removed the testing frontend's legacy `:8080` mapping** — `http://192.168.100.117/`
  is the one and only testing URL; verify scripts, Telegram webUrl default and docs
  updated to `:80`.
- 2026-09-23 — repo initialized on the Samba share, pushed to GitHub; `.env.*` gitignored.
- 2026-09-23 — prod deploy fixes: pre-flight typecheck skips when host has no node/tsc;
  backend loopback remapped to avoid the frontend :3000 clash.
- 2026-09-23 — testing frontend now also binds port 80 (plain URL, no port in browser).
- 2026-09-23 — inventory hardening: atomic item codes (`NumberingService.nextStable`),
  transactional fulfill (fresh stock reads) / reject (closes doc too), item images JWT-protected
  via `?token=` (`<img>` tags pass the token as a query param), single `ScheduleModule.forRoot()`
  in AppModule.
- 2026-09-23 — **single-server topology**: there is no second (101) server — 110 runs
  testing (`ams`: :80/:8080) and production (`ams-prod`: :3080) side by side; removed the
  old rsync-to-101 deploy script.
- 2026-09-23 — removed a hardcoded server password from `bootstrap-server.sh` (pass `PW=` env);
  added `provision-new-server.sh` for the future physical server; documented the
  ready-to-deploy playbook (§8).
- 2026-09-23 — announcements MVP live (migration 24/25): create/schedule/publish, targeting,
  read/ack tracking, notifications.
- 2026-09-23 — attachments generalized: `attachments.announcementId` (migration 26),
  ownership-checked upload, cleanup on announcement delete; announcements E2E verify
  script (`verify-announcements.sh`, 17 steps).
- 2026-09-23 — **RBAC aligned with plan §5b**: `announcements.read` granted to all roles
  including PURCHASING/FINANCE (migration 27 + boot seed); Permission Matrix screen now
  labels all 19 codes; added `verify-rbac.sh` (guard 403/200 checks, runtime matrix edit,
  superuser lock, audit logging).
- 2026-09-23 — announcements v2: **Unpublish** (PUBLISHED → DRAFT, read/ack history kept,
  audit-logged), rich-text compose (sanitized HTML: bold/italic/underline/strike, H2/H3,
  lists, alignment — script/style/event handlers stripped server-side), notification and
  Telegram bodies now plain text, photo-first attachments (image grid + zoom, docs as
  download cards), 10-file per-announcement cap, admin detail view.
- 2026-12-07 — media URLs no longer carry the session JWT: `<img>`/`<a>` URLs get a
  60-second single-use ticket bound to one path from `POST /auth/media-ticket`
  (`?ticket=`), the guard rejects `?token=` outright, and the SSE stream moved to
  `fetch()` with an Authorization header. `npm test` now runs `media-ticket`.
- 2026-12-10 — the two clock-dependent Telegram suites no longer fail at night: they
  run on a pinned instant (`test/fake-clock.js`), which also fixed a check that broke
  whenever now+2h happened to be 13:00. `head-handoff`, `trip-mirror` and
  `telegram-assign-e2e` joined `npm test` (81 suites; the last one needed two missing
  fakes, not a rewrite). New `npm run test:hours` (`test/run-hours.js`) re-runs the
  suite at six simulated Yangon hours — 00:05, 03:00, 05:45, 07:05, 17:45, 23:30 —
  so a new clock-dependent test is caught when it lands.
