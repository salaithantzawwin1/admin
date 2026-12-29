# CAR-202612-0101 / CAR-202612-0102 Production correction — approval record, backup location, run and rollback checklist

- **Plan reference:** `docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md` §24.8 (correction plan), §24.8.1 (scripts and Testing dry-run), §24.8.2 (this preparation record).
- **Status (2026-12-29):** PREPARED ONLY — **PENDING USER/BUSINESS APPROVAL — NOT EXECUTED**. Production data, code, config and notifications are unchanged.
- **Scripts commit:** `65ffe68` (`scripts/server/correct-0101-0102-backup.sql`, `-precondition.sql`, `-apply.sql`, `-postcheck.sql`, `-rollback.sql`, `verify-0101-0102-dryrun.sh`).
- **Testing evidence:** dry-run PASS on `ams-test-db-1` (§24.8.1); baseline restored `docs 90 / assignments 33 / legs 35 / trips 19 / notifications 1108 / audits 2993`.

---

## 1. Approval record (fill in BEFORE any Production write)

Copy this section into the approval record, or complete it here and commit the completed file. Do not run `apply` until every approval field is filled.

| Field | Value |
|---|---|
| Record ID | `CAR-0101-0102-20261229` |
| Plan / runbook | `docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md` §24.8; this file |
| Requested correction | Backfill real shared Depart/Back/Release timestamps on `CAR-202612-0102` assignment, mark 0102 request `COMPLETED`, keep 0102 leg/trip `COMPLETED` and odometer unchanged, release driver to `AVAILABLE`, add one audit row `CAR_TRIP_DATA_CORRECTION` |
| Risk level | Medium (direct Production DB data update; reversible by SQL rollback from backup) |
| Current status | **EXECUTED — CORRECTION COMMITTED 2026-12-29 12:18:48Z; POSTCHECK PASS; ROLLBACK NOT USED; reminder quiet-cycle watch PASS 2026-12-29 12:30:23Z** |
| Decision | ☑ APPROVE  ☐ REJECT |
| Approver name / title | User (Freebuff chat approval) |
| Approval date/time (UTC / Yangon) | 2026-12-29 12:18Z / 2026-12-29 18:48 Yangon |
| Approval reference (message / email / ticket / meeting note) | Freebuff chat: "Approval ရပြီးပါပြီ။ §24.8.2 runbook အတိုင်း Production 0101/0102 correction ကို pg_dump backup၊ precondition၊ apply နဲ့ postcheck အထိ အစဉ်လိုက် လုပ်ပေးပါ။ ပြဿနာတက်ရင် rollback SQL အတိုင်း ပြန်လျှော့ပါ။" (2026-12-29) |
| Conditions / limits | Follow §24.8.2 runbook in order: pg_dump backup → backup SQL → precondition → apply → postcheck. If any problem occurs, roll back per rollback SQL/checklist. Only rows in §24.8 scope may change. |
| Approver signature or initials | Chat approval (no signature) |

**Execution operator fields (fill at run time):**

| Field | Value |
|---|---|
| Operator name / account | Freebuff (Buffy) via glgadmin on 192.168.100.117 |
| Run start / end (UTC) | 2026-12-29 12:18:04Z / 2026-12-29 12:18:48Z (smoke read 12:19:08Z) |
| pg_dump backup file | `/opt/admin/backups/0101-0102-correction/ams-prod_before-0101-0102_2026-12-29_121826.sql.gz` (1.3M, 112 tables, gzip + complete marker OK) |
| pg_dump backup SHA-256 | `ac48725cbd7992f55ac22037556fff6d834588dc40558e1b97b39a8dfa34d104` (verified with `sha256sum -c` OK) |
| Backup SQL schema created at (UTC) | 2026-12-29 12:18:41.717179 (`car_correction_0102_backup`: requests 2, assignments 2, legs 2, trips 2, driver 1, vehicle 1) |
| Precondition result | ☑ PASS  ☐ FAIL |
| Apply result | ☑ COMMITTED  ☐ ABORTED (rows updated: assignment 1, leg 1, request 1, driver 1, audit 1) |
| Postcheck result | ☑ PASS  ☐ FAIL (0101/0102 both `COMPLETED`, identical depart/back/release, leg/trip `COMPLETED`, driver/vehicle `AVAILABLE`, vehicle 235930, group open assignments 0) |
| Reminder/overdue quiet check (time/result) | PASS — read-only check after the 19:00 Yangon / 12:30:23Z reminder tick: backend log shows `ending-soon nudge sent for 1 assignment(s)` (other assignment), 0 notifications for 0101/0102 and 0 new notifications overall after correction audit `12:18:48.167`; only 0102 audit row after correction is `CAR_TRIP_DATA_CORRECTION`; no CAR-202612-0102 entry in reminder logs; 0102 still `COMPLETED`, driver `AVAILABLE`, build `4b8418a`, health 200. |
| Rollback used? | ☑ No  ☐ Yes (fill section 4) |

### 1.1 Change scope and fixed IDs

| Item | Value |
|---|---|
| Shared group | `sharedTripId 8e11603c-1cd8-46d7-b67f-9e320b695100` |
| 0101 reference (unchanged) | request `4dee25cd-38bf-41ba-80d0-174e27f21cc2` / car_request `1d460d2b-e591-41fa-a805-f1368514c8a8`; assignment `a1a98040-c231-4ccf-a915-5747eff369a4`; leg `1af97b2b-ebe7-4244-91e1-dc6cc77acdcb`; trip `2ba73b16-955a-40aa-b6fd-c3662f72a6af` |
| 0102 target | request `e8ee23fb-7559-4b9b-887f-d09e4293ca72` / car_request `9755d954-16e9-4b7d-8f8a-e5ddc9d46af8`; assignment `aabb6ead-cd79-446b-bf9e-3615fbc11ddd`; leg `f664117d-7611-4764-814c-dfc63a656883`; trip `6d7c67aa-d9cd-4cf0-87a7-28948a752670` |
| Driver | Kyaw Thiha Maw `58fb88d0-82c2-49bd-858b-fe97c3fe0216` (`ON_TRIP` → `AVAILABLE`) |
| Vehicle | `4E2241` `c35f693f-20be-47f0-b624-39e2c2cd456b` (`AVAILABLE`, 235930 km, unchanged) |
| Correction audit row | fixed id `01010102-0000-4000-8000-010101020102`, action `CAR_TRIP_DATA_CORRECTION`, module `CARS`, severity `WARNING`, recordId `e8ee23fb-7559-4b9b-887f-d09e4293ca72`; username defaults to `sysadmin` (edit `c_operator` in apply SQL if another admin approves/executes) |
| Timestamps copied from 0101 | depart `2026-12-29 06:43:07.599`; back `2026-12-29 10:06:53.083`; release `2026-12-29 10:06:56.896` (UTC) |
| What does NOT change | 0101 rows; 0102 leg status `COMPLETED`; 0102 trip status/times/mileage (`10:06:52.587Z`, `235888 -> 235930`); odometer/photos; `estimatedReturnAt 11:00Z`; vehicle; notifications/Telegram; other audits |

### 1.2 Pre-change state (read-only evidence, Production 2026-12-29 ~12:11Z)

| Item | 0101 | 0102 |
|---|---|---|
| Request | `COMPLETED`, updated `10:06:56.887Z` | `IN_PROGRESS`, updated `06:40:17.127Z` |
| Assignment | depart `06:43:07.599Z`, back `10:06:53.083Z`, released `10:06:56.896Z`, odo `235888 -> 235930` | depart/back/released **NULL**, odo `235888 -> 235930`, ETA `11:00Z` |
| Leg | `COMPLETED`, stamps set, released `10:06:56.896Z` | `COMPLETED`, depart/back **NULL**, updated `10:06:52.599Z` |
| Trip | `COMPLETED`, completed `10:06:52.534Z`, odo `235888 -> 235930` | `COMPLETED`, completed `10:06:52.587Z`, odo `235888 -> 235930` |
| Driver / vehicle | driver `ON_TRIP`; vehicle `AVAILABLE` 235930 km; other open assignments for vehicle/driver = 0; group open assignments = 1 (0102 only) | same |
| Existing correction audit / backup schema | `0` / absent | `0` / absent |
| Production runtime | `/api/build` backend `4b8418a`, startedAt `2026-12-29T09:50:05.587Z`; health `200` | same |

---

## 2. pg_dump backup location and preparation

- **Dedicated folder (created 2026-12-29, mode `750`, owner `glgadmin`):**
  `/opt/admin/backups/0101-0102-correction/`
  (parent `/opt/admin/backups/` holds existing nightly dumps; do not delete or overwrite those. Free space on `/opt/admin`: ~674 GB at preparation time.)
- **Backup file name pattern:**
  `/opt/admin/backups/0101-0102-correction/ams-prod_before-0101-0102_<YYYY-MM-DD_HHMMSS>.sql.gz`
  plus hash file `...sql.gz.sha256`.
- **Taking the backup (run only after approval; read-only on Production data):**

```bash
cd /opt/admin
BDIR=/opt/admin/backups/0101-0102-correction
STAMP=$(date -u +%Y-%m-%d_%H%M%S)
OUT="$BDIR/ams-prod_before-0101-0102_${STAMP}.sql.gz"
TMP="$OUT.tmp"
docker exec ams-db-1 pg_dump -U ams -d ams --no-owner | gzip > "$TMP"
mv "$TMP" "$OUT"
gzip -t "$OUT"
gzip -cd "$OUT" | tail -10 | grep -q "PostgreSQL database dump complete"
echo "tables: $(gzip -cd "$OUT" | grep -c '^CREATE TABLE')"
sha256sum "$OUT" | tee "$OUT.sha256"
ls -lh "$OUT" "$OUT.sha256"
```

- **Acceptance checks before apply:** file exists in the folder above; `gzip -t` passes; dump ends with `PostgreSQL database dump complete`; `CREATE TABLE` count is non-zero (~100+ tables, same as nightly dump); `sha256sum` recorded in section 1 and in the final report; backup time recorded (UTC).
- Also run step 1 `correct-0101-0102-backup.sql`, which creates the in-database row backup schema `car_correction_0102_backup` and records `backup_info`. Keep **both** the dump file and the backup schema until business sign-off (recommended at least 7 days). Drop the backup schema only with approval; keep the nightly retention untouched.

---

## 3. Run checklist (Production; only after approval)

**Hard preconditions — stop if any item fails:**

1. ☐ Approval record section 1 is complete (APPROVE, approver, date/time, reference) and this runbook is committed.
2. ☐ Confirm Production is still the expected baseline (read-only): `/api/build` backend `4b8418a`, health `200`; 0102 request `IN_PROGRESS`, assignment open with NULL dep/back/released, leg/trip `COMPLETED`, driver `ON_TRIP`, vehicle `AVAILABLE`, no correction audit row, no `car_correction_0102_backup` schema.
3. ☐ Take and verify the `pg_dump` backup file + SHA-256 in `/opt/admin/backups/0101-0102-correction/` (section 2); record path/time/hash in section 1.
4. ☐ Run step 1 backup SQL and record result:
   `docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 -f - < scripts/server/correct-0101-0102-backup.sql`
   Expect `BACKUP` row and `COMMIT`; `car_correction_0102_backup` exists with `2/2/2/2/1/1` rows.
5. ☐ Run step 2 precondition SQL:
   `docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 -f - < scripts/server/correct-0101-0102-precondition.sql`
   Expect `PRECONDITION | PASS`. If it raises, **STOP** (nothing changed) and report.
6. ☐ Confirm no one is working 0101/0102 in UI/Telegram; do not use UI Back/Complete, Telegram Back/undo, driver taps, or old “leg → DEPARTED” path.

**Apply and verify:**

7. ☐ Ensure `c_operator` in `correct-0101-0102-apply.sql` matches the approving/executing admin (default `sysadmin`). Run step 3 apply SQL:
   `docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 -f - < scripts/server/correct-0101-0102-apply.sql`
   Expect `NOTICE: Apply checks passed...` and `APPLY | COMMITTED`. Any `ERROR` rolls back the transaction automatically — record it and stop.
8. ☐ Run step 4 postcheck SQL:
   `docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 -f - < scripts/server/correct-0101-0102-postcheck.sql`
   Expect `POST-CHECK | PASS` and both rows `COMPLETED` with identical depart/back/release, `leg_status COMPLETED`, `trip_status COMPLETED`, driver `AVAILABLE`, vehicle `AVAILABLE`, `235930`.
9. ☐ Read-only smoke: `/api/build` still `4b8418a`, health `200`; no new 0101/0102 notification; watch one reminder/overdue cycle (at least 15 minutes) to confirm 0102 is no longer alerted; check `audit_logs` correction row once.
10. ☐ Fill section 1 execution fields; keep backup dump + backup schema until sign-off; report result (commit only docs/evidence, no Production deploy implied).

**Abort rules:** any precondition mismatch, backup failure/empty dump, row-count `ERROR`, or postcheck failure = stop, do not retry blindly, record output and escalate. Apply is transactional; partial apply does not commit.

---

## 4. Rollback checklist (only for an approved incident/business decision)

**Trigger:** wrong rows touched, postcheck failure, unexpected alert/duplicate, or business asks to undo. Data rollback is separate from any later code rollback.

1. ☐ Get explicit approval for rollback (record reference/time in section 4).
2. ☐ Confirm the corrected state and backup schema exist (rollback SQL checks these; if backup schema is missing, **STOP** — restore from dump instead with a separate approved plan).
3. ☐ Run step 5 rollback SQL:
   `docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 -f - < scripts/server/correct-0101-0102-rollback.sql`
   Expect `ROLLBACK | COMMITTED`.
4. ☐ Run step 2 precondition SQL again; expect `PRECONDITION | PASS` (0102 back to `IN_PROGRESS`, assignment dep/back/released NULL, driver `ON_TRIP`; 0101/trip/odo untouched; correction audit row gone).
5. ☐ Read-only verify: correction audit row `0`; 0101 unchanged; 0102 leg stays `COMPLETED`; recovery audit predecessor rows untouched; no notification changes.
6. ☐ Note: while Production remains on build `4b8418a`, rollback restores the stale open 0102 and its overdue/reminder alerts. Decide alert suppression/Production fix deploy separately; do not combine automatically.
7. ☐ Record rollback result in section 4 and final report. Keep dump + backup schema until final sign-off.

| Rollback field | Value |
|---|---|
| Rollback approval reference | ______________________________ |
| Rollback date/time (UTC) | ______________________________ |
| Operator | ______________________________ |
| Rollback SQL result | ☐ COMMITTED  ☐ ABORTED |
| Precondition after rollback | ☐ PASS  ☐ FAIL |
| Notes | ______________________________ |

---

## 5. Final sign-off and backup disposal

| Field | Value |
|---|---|
| Business sign-off date / reference | ______________________________ |
| Keep backup until at least (recommended >= 7 days) | ______________________________ |
| Approval to drop backup schema `car_correction_0102_backup` | ______________________________ |
| Dump retention decision (keep per DEPLOYMENT §5d/§5e; never delete nightly dumps) | ______________________________ |
