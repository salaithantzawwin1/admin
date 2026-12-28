"""Unit tests for scripts/server/backup-job.py (Phase 1 backup engine)."""
from __future__ import annotations

import contextlib
import importlib.util
import json
import os
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "backup-job.py"
_SPEC = importlib.util.spec_from_file_location("backup_job", SCRIPT_PATH)
assert _SPEC and _SPEC.loader
backup_job = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(backup_job)

YANGON = ZoneInfo("Asia/Yangon")


def complete_dump(tables: int = 1) -> bytes:
    # Real pg_dump prints the complete marker at the very end, after the DDL.
    lines = ["--"]
    for index in range(tables):
        lines.append(f"CREATE TABLE public.t_{index} (id integer);")
    lines.append("-- PostgreSQL database dump complete")
    return ("\n".join(lines) + "\n").encode("utf-8")


class FakeNASJob(backup_job.BackupJob):
    def __init__(self, *args, nas_dir: Path, **kwargs):
        super().__init__(*args, **kwargs)
        self.nas_dir = Path(nas_dir)
        self.nas_attempts = 0

    @contextlib.contextmanager
    def _nas_session(self, config):
        self.nas_attempts += 1
        yield self.nas_dir


class FailingNASJob(backup_job.BackupJob):
    @contextlib.contextmanager
    def _nas_session(self, config):
        raise backup_job.BackupError("mount failed: secret-nas-password")
        yield Path("/nonexistent")  # pragma: no cover


class BackupJobTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name) / "project"
        self.root.mkdir()
        self.work = self.root / "backup"
        self.env_file = self.root / ".env.prod"
        self.env_file.write_text(
            "POSTGRES_DB=ams_test\nPOSTGRES_USER=ams_user\nPOSTGRES_PASSWORD=secret-db-password\n",
            encoding="utf-8",
        )
        (self.root / "app.py").write_text("print('ams')\n", encoding="utf-8")
        (self.root / "src").mkdir()
        (self.root / "src" / "main.py").write_text("VALUE = 1\n", encoding="utf-8")
        self.now = datetime(2026, 12, 27, 1, 30, 0, tzinfo=YANGON)
        self.job = backup_job.BackupJob(
            work_dir=self.work,
            project_root=self.root,
            env_file=self.env_file,
            now_fn=lambda: self.now,
        )

    def config_with(self, job: backup_job.BackupJob, overrides: dict) -> dict:
        cfg = backup_job.deep_merge(job.load_config(), overrides)
        job.save_config(cfg)
        return cfg

    def patch_dump(self, content: bytes | None = None, returncode: int = 0):
        payload = complete_dump() if content is None else content

        def fake_run(command, *args, **kwargs):
            stdout = kwargs.get("stdout")
            if stdout is not None:
                stdout.write(payload)
            return subprocess.CompletedProcess(command, returncode, stderr=b"")

        return patch.object(backup_job.subprocess, "run", side_effect=fake_run)

    def make_weekly_project(self):
        (self.root / "node_modules" / "pkg").mkdir(parents=True)
        (self.root / "node_modules" / "pkg" / "index.js").write_text("x", encoding="utf-8")
        (self.root / ".git").mkdir()
        (self.root / ".git" / "config").write_text("secret", encoding="utf-8")
        (self.root / "__pycache__").mkdir()
        (self.root / "__pycache__" / "x.pyc").write_bytes(b"pyc")
        (self.root / "venv").mkdir()
        (self.root / "venv" / "bin").write_text("x", encoding="utf-8")
        (self.root / ".venv").mkdir()
        (self.root / ".venv" / "bin").write_text("x", encoding="utf-8")
        (self.root / "tmp").mkdir()
        (self.root / "tmp" / "scratch").write_text("x", encoding="utf-8")
        (self.root / "cache").mkdir()
        (self.root / "cache" / "data").write_text("x", encoding="utf-8")
        (self.root / "backups").mkdir()
        (self.root / "backups" / "legacy.sql.gz").write_bytes(b"legacy")
        (self.root / "debug.log").write_text("log", encoding="utf-8")
        outside = Path(self._tmp.name) / "outside-secret.txt"
        outside.write_text("outside", encoding="utf-8")
        os.symlink(outside, self.root / "external-link.txt")
        outside_dir = Path(self._tmp.name) / "outside-dir"
        outside_dir.mkdir()
        (outside_dir / "file.txt").write_text("outside", encoding="utf-8")
        os.symlink(outside_dir, self.root / "external-dir")

    # ---------- normalization + config ----------

    def test_normalize_share_path(self):
        self.assertEqual(backup_job.normalize_share_path("smb://nas.local/backup/ams"), "//nas.local/backup/ams")
        self.assertEqual(backup_job.normalize_share_path("SMB://nas.local//backup/ams/"), "//nas.local/backup/ams")
        self.assertEqual(backup_job.normalize_share_path("\\\\192.168.1.20\\share\\sub"), "//192.168.1.20/share/sub")
        self.assertEqual(backup_job.normalize_share_path("//nas-host/share"), "//nas-host/share")
        for bad in ("", "smb://onlyhost", "//host", "http://host/share", "//host/share/../x", "//host/share name/x", "//host/..", "//bad host/share"):
            self.assertEqual(backup_job.normalize_share_path(bad), "", bad)

    def test_presets_from_env_json_and_csv(self):
        raw = json.dumps([
            {"label": "Primary", "path": "smb://nas-primary/backup/ams"},
            {"label": "Archive", "path": "//nas-secondary/share"},
            {"label": "Bad", "path": "not-a-path"},
        ])
        with patch.dict(os.environ, {"BACKUP_NAS_PRESETS": raw}):
            cfg = backup_job.default_config()
        self.assertEqual(
            cfg["nas"]["presets"],
            [
                {"label": "Primary", "path": "//nas-primary/backup/ams"},
                {"label": "Archive", "path": "//nas-secondary/share"},
            ],
        )
        with patch.dict(os.environ, {"BACKUP_NAS_PRESETS": r"\\nas-a\backup\ams, smb://nas-b/share"}):
            self.assertEqual(
                backup_job.parse_nas_presets(os.environ["BACKUP_NAS_PRESETS"]),
                [
                    {"label": "//nas-a/backup/ams", "path": "//nas-a/backup/ams"},
                    {"label": "//nas-b/share", "path": "//nas-b/share"},
                ],
            )

    def test_config_defaults_merge_password_and_modes(self):
        self.job.ensure_work_dir()
        self.assertEqual(stat.S_IMODE(self.work.stat().st_mode), 0o700)
        self.job.save_config(self.job.load_config())
        self.assertEqual(stat.S_IMODE(self.job.config_path.stat().st_mode), 0o600)
        self.job.config_path.write_text('{"nas":{"password":"keep-me"}}', encoding="utf-8")
        self.job.config_path.chmod(0o600)
        cfg = self.job.load_config()
        self.assertEqual(cfg["nas"]["password"], "keep-me")
        self.assertEqual(cfg["retention"], {"local_days": 60, "nas_days": 180})
        self.assertEqual(cfg["schedule"]["daily"], {"enabled": True, "time": "02:00", "type": "database"})
        self.assertEqual(cfg["schedule"]["weekly"]["day"], "Sunday")
        self.assertIn("state.json", str(self.job.state_path))

    def test_validate_config_rejects_bad_values(self):
        cfg = self.job.load_config()
        cfg["schedule"]["daily"]["time"] = "25:00"
        with self.assertRaises(backup_job.BackupError):
            self.job.save_config(cfg)
        cfg = self.job.load_config()
        cfg["schedule"]["weekly"]["day"] = "Funday"
        with self.assertRaises(backup_job.BackupError):
            self.job.save_config(cfg)
        cfg = self.job.load_config()
        cfg["retention"]["local_days"] = 0
        with self.assertRaises(backup_job.BackupError):
            self.job.save_config(cfg)
        cfg = self.job.load_config()
        cfg["nas"]["share_path"] = "smb://onlyhost"
        with self.assertRaises(backup_job.BackupError):
            self.job.save_config(cfg)

    # ---------- dump + archives ----------

    def test_daily_backup_manifest_checksum_and_dump_without_password_in_argv(self):
        self.config_with(self.job, {"nas": {"enabled": False}})
        commands = []

        def fake_run(command, *args, **kwargs):
            commands.append(command)
            kwargs["stdout"].write(complete_dump(2))
            return subprocess.CompletedProcess(command, 0, stderr=b"")

        with patch.object(backup_job.subprocess, "run", side_effect=fake_run):
            record = self.job.run_backup("daily")
        self.assertEqual(record["local_status"], "success")
        self.assertEqual(record["nas_status"], "disabled")
        self.assertEqual(backup_job.derive_status(record["local_status"], record["nas_status"]), "success")
        self.assertEqual(record["filename"], "ams-db-daily-20261227.tar.gz")
        self.assertEqual(record["deleted_old_files"], 0)
        self.assertEqual(record["deleted_old_local"], 0)
        self.assertEqual(record["deleted_old_nas"], 0)
        archive = self.work / record["filename"]
        self.assertTrue(archive.is_file())
        self.assertEqual(record["size_bytes"], archive.stat().st_size)
        self.assertEqual(record["archive_sha256"], backup_job.sha256_file(archive))
        self.assertTrue((self.work / "ams-db-daily-20261227.tar.gz.sha256").is_file())
        self.assertTrue(commands)
        flat = " ".join(str(part) for part in commands[0])
        self.assertNotIn("secret-db-password", flat)
        self.assertNotIn("secret-db-password", (self.work / "backup.log").read_text(encoding="utf-8"))
        self.assertIn("pg_dump", commands[0])
        self.assertIn("--no-owner", commands[0])
        with tarfile.open(archive, "r:gz") as tar:
            names = tar.getnames()
            self.assertIn("db/dump.sql", names)
            self.assertIn("manifest.json", names)
            manifest = json.loads(tar.extractfile("manifest.json").read().decode("utf-8"))
        self.assertEqual(manifest["type"], "daily")
        self.assertEqual(manifest["content"], "database")
        self.assertEqual(manifest["sources"], ["database"])
        self.assertEqual(manifest["created_at"], self.now.isoformat())
        self.assertGreater(manifest["size"], 0)
        self.assertEqual(len(manifest["checksum"]), 64)
        self.assertEqual(manifest["payload"]["checksum"], manifest["checksum"])
        runs = self.job.read_runs()
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["id"], record["id"])
        for key in ("id", "started_at", "type", "content", "local_status", "nas_status", "size_bytes", "deleted_old_files"):
            self.assertIn(key, runs[0])

    def test_dump_validation_rejects_empty_or_incomplete_dump(self):
        self.config_with(self.job, {"nas": {"enabled": False}})
        with self.patch_dump(content=b"-- PostgreSQL database dump complete\n"):
            record = self.job.run_backup("daily")
        self.assertEqual(record["local_status"], "failed")
        self.assertIn("0 tables", record["error"])
        self.assertEqual(list(self.work.glob("ams-*.tar.gz")), [])
        with self.patch_dump(content=b"CREATE TABLE public.t (id integer);\n"):
            record = self.job.run_backup("daily")
        self.assertEqual(record["local_status"], "failed")
        self.assertIn("incomplete", record["error"])
        self.assertEqual(list(self.work.glob("ams-*.tar.gz")), [])
        self.assertFalse(list(self.work.glob(".stage-*")))

    def test_weekly_archive_excludes_backup_roots_and_skips_symlinks(self):
        self.make_weekly_project()
        self.config_with(self.job, {"nas": {"enabled": False}})
        with self.patch_dump():
            record = self.job.run_backup("weekly")
        self.assertEqual(record["local_status"], "success")
        self.assertEqual(record["content"], "database+code")
        self.assertEqual(record["filename"], "ams-full-weekly-202652.tar.gz")
        with tarfile.open(self.work / record["filename"], "r:gz") as tar:
            names = set(tar.getnames())
            manifest = json.loads(tar.extractfile("manifest.json").read().decode("utf-8"))
        self.assertIn("db/dump.sql", names)
        self.assertIn("code/app.py", names)
        self.assertIn("code/src/main.py", names)
        self.assertEqual(manifest["sources"], ["database", "code"])
        self.assertEqual(manifest["type"], "weekly")
        for excluded in (
            "code/debug.log",
            "code/node_modules/pkg/index.js",
            "code/.git/config",
            "code/__pycache__/x.pyc",
            "code/venv/bin",
            "code/.venv/bin",
            "code/tmp/scratch",
            "code/cache/data",
            "code/backups/legacy.sql.gz",
            "code/external-link.txt",
            "code/external-dir/file.txt",
        ):
            self.assertNotIn(excluded, names)
        self.assertFalse(any(name.startswith("code/backup/") for name in names))

    def test_manual_backup_naming_and_content(self):
        self.config_with(self.job, {"nas": {"enabled": False}})
        self.now = datetime(2026, 12, 27, 14, 35, 6, tzinfo=YANGON)
        with self.patch_dump():
            record = self.job.run_backup("manual", "database")
        self.assertEqual(record["filename"], "ams-manual-20261227-143506.tar.gz")
        self.assertEqual(record["content"], "database")
        with tarfile.open(self.work / record["filename"], "r:gz") as tar:
            names = set(tar.getnames())
        self.assertIn("db/dump.sql", names)
        self.assertFalse(any(name.startswith("code/") for name in names))

    # ---------- retention ----------

    def test_retention_removes_only_old_allowed_files_and_keeps_newest(self):
        root = Path(self._tmp.name) / "retention"
        root.mkdir()
        for name in (
            "ams-db-daily-20260101.tar.gz",
            "ams-db-daily-20261226.tar.gz",
            "ams-manual-20260102-010203.tar.gz",
            "ams-full-weekly-202501.tar.gz",
            "notes.txt",
            "ams-db-daily-not-a-date.tar.gz",
        ):
            (root / name).write_text("x", encoding="utf-8")
        outside = Path(self._tmp.name) / "outside.tar.gz"
        outside.write_text("keep", encoding="utf-8")
        os.symlink(outside, root / "ams-db-daily-20200101.tar.gz")
        deleted = backup_job.prune_retention(root, 60, datetime(2026, 12, 27, 1, 30, tzinfo=YANGON))
        self.assertEqual(deleted, 3)
        self.assertFalse((root / "ams-db-daily-20260101.tar.gz").exists())
        self.assertFalse((root / "ams-manual-20260102-010203.tar.gz").exists())
        self.assertFalse((root / "ams-full-weekly-202501.tar.gz").exists())
        self.assertTrue((root / "ams-db-daily-20261226.tar.gz").exists())
        self.assertTrue((root / "notes.txt").exists())
        self.assertTrue((root / "ams-db-daily-not-a-date.tar.gz").exists())
        self.assertTrue((root / "ams-db-daily-20200101.tar.gz").is_symlink())
        self.assertTrue(outside.exists())

        only = Path(self._tmp.name) / "retention-only"
        only.mkdir()
        (only / "ams-db-daily-20200101.tar.gz").write_text("x", encoding="utf-8")
        self.assertEqual(backup_job.prune_retention(only, 1, datetime(2026, 12, 27, tzinfo=YANGON)), 0)
        self.assertTrue((only / "ams-db-daily-20200101.tar.gz").exists())

    def test_retention_never_deletes_restore_guide(self):
        root = Path(self._tmp.name) / "retention-guide"
        root.mkdir()
        guide = root / "RESTORE_GUIDE.md"
        guide.write_text("# Restore guide\n", encoding="utf-8")
        old = root / "ams-full-weekly-202501.tar.gz"
        old.write_text("old", encoding="utf-8")
        newer = root / "ams-full-weekly-202652.tar.gz"
        newer.write_text("new", encoding="utf-8")
        deleted = backup_job.prune_retention(
            root, 1, datetime(2026, 12, 27, 1, 30, tzinfo=YANGON)
        )
        self.assertEqual(deleted, 1)
        self.assertFalse(old.exists())
        self.assertTrue(newer.exists())
        self.assertTrue(guide.exists())
        self.assertEqual(guide.read_text(encoding="utf-8"), "# Restore guide\n")

    def test_local_and_nas_retention_counts_are_split(self):
        self.config_with(
            self.job,
            {
                "nas": {
                    "enabled": True,
                    "share_path": "smb://nas.local/backup/ams",
                    "username": "ams-backup",
                    "password": "secret-nas-password",
                },
            },
        )
        nas_dir = Path(self._tmp.name) / "nas"
        nas_dir.mkdir()
        (nas_dir / "ams-db-daily-20250101.tar.gz").write_text("old-nas", encoding="utf-8")
        (nas_dir / "unrelated.txt").write_text("keep", encoding="utf-8")
        job = FakeNASJob(
            work_dir=self.work,
            project_root=self.root,
            env_file=self.env_file,
            now_fn=lambda: self.now,
            nas_dir=nas_dir,
        )
        self.job.ensure_work_dir()
        (self.work / "ams-db-daily-20250101.tar.gz").write_text("old-local", encoding="utf-8")
        with self.patch_dump():
            record = job.run_backup("daily")
        self.assertEqual(record["local_status"], "success")
        self.assertEqual(record["nas_status"], "success")
        self.assertEqual(record["deleted_old_local"], 1)
        self.assertEqual(record["deleted_old_nas"], 1)
        self.assertEqual(record["deleted_old_files"], 2)
        self.assertFalse((self.work / "ams-db-daily-20250101.tar.gz").exists())
        self.assertFalse((nas_dir / "ams-db-daily-20250101.tar.gz").exists())
        self.assertTrue((nas_dir / record["filename"]).is_file())
        self.assertTrue((nas_dir / "unrelated.txt").is_file())
        status = job.get_status()
        self.assertEqual(status["nas"]["connected"], True)
        self.assertEqual(status["nas"]["writable"], True)
        self.assertGreater(status["nas"]["free_bytes"], 0)
        self.assertGreater(status["nas"]["total_bytes"], 0)
        self.assertIsNotNone(status["nas"]["checked_at"])

    def test_keep_local_false_removes_local_only_after_nas_success(self):
        self.config_with(
            self.job,
            {
                "backup": {"keep_local": False},
                "nas": {
                    "enabled": True,
                    "share_path": "//nas.local/backup/ams",
                    "username": "ams-backup",
                    "password": "secret-nas-password",
                },
            },
        )
        nas_dir = Path(self._tmp.name) / "nas-keep-local"
        nas_dir.mkdir()
        job = FakeNASJob(
            work_dir=self.work,
            project_root=self.root,
            env_file=self.env_file,
            now_fn=lambda: self.now,
            nas_dir=nas_dir,
        )
        with self.patch_dump():
            record = job.run_backup("daily")
        self.assertEqual(record["local_status"], "success")
        self.assertEqual(record["nas_status"], "success")
        self.assertTrue((nas_dir / record["filename"]).is_file())
        self.assertFalse((self.work / record["filename"]).exists())
        self.assertFalse((self.work / (record["filename"] + ".sha256")).exists())
        self.assertIsNone(record["local_path"])
        self.assertTrue(record.get("local_deleted"))
        self.assertEqual(record["size_bytes"], (nas_dir / record["filename"]).stat().st_size)

        # NAS failure must keep the local copy even when keep_local is false.
        failed = FailingNASJob(
            work_dir=self.work,
            project_root=self.root,
            env_file=self.env_file,
            now_fn=lambda: datetime(2026, 12, 28, 1, 30, tzinfo=YANGON),
        )
        failed.logger = job.logger
        with self.patch_dump():
            failed_record = failed.run_backup("daily")
        self.assertEqual(failed_record["local_status"], "success")
        self.assertEqual(failed_record["nas_status"], "failed")
        self.assertTrue((self.work / failed_record["filename"]).is_file())

    def test_reset_preserves_server_presets(self):
        presets = [{"label": "Primary NAS", "path": "//192.168.100.250/backup"}]
        self.config_with(
            self.job,
            {
                "nas": {
                    "enabled": True,
                    "share_path": "//192.168.100.250/backup",
                    "username": "ams-backup",
                    "password": "secret-nas-password",
                    "presets": presets,
                }
            },
        )
        reset = self.job.reset_config()
        self.assertEqual(reset["nas"]["password"], "")
        self.assertEqual(reset["nas"]["share_path"], "")
        self.assertEqual(reset["nas"]["presets"], presets)

    # ---------- failure handling + connection tests ----------

    def test_nas_failure_keeps_local_backup_and_redacts_password(self):
        self.config_with(
            self.job,
            {
                "nas": {
                    "enabled": True,
                    "share_path": "smb://nas.local/backup/ams",
                    "username": "ams-backup",
                    "password": "secret-nas-password",
                },
            },
        )
        job = FailingNASJob(
            work_dir=self.work,
            project_root=self.root,
            env_file=self.env_file,
            now_fn=lambda: self.now,
        )
        with self.patch_dump():
            record = job.run_backup("daily")
        self.assertEqual(record["local_status"], "success")
        self.assertEqual(record["nas_status"], "failed")
        self.assertTrue((self.work / record["filename"]).is_file())
        self.assertIn("[REDACTED]", record["error"])
        self.assertNotIn("secret-nas-password", record["error"])
        log_text = (self.work / "backup.log").read_text(encoding="utf-8")
        self.assertNotIn("secret-nas-password", log_text)
        self.assertEqual(backup_job.derive_status(record["local_status"], record["nas_status"]), "partial")
        self.assertEqual(job.get_status()["nas"]["connected"], False)

    def test_local_dump_failure_records_failed_and_no_archive(self):
        self.config_with(self.job, {"nas": {"enabled": True, "share_path": "smb://nas.local/share"}})
        with self.patch_dump(returncode=1):
            record = self.job.run_backup("daily")
        self.assertEqual(record["local_status"], "failed")
        self.assertEqual(record["nas_status"], "failed")
        self.assertEqual(record["size_bytes"], 0)
        self.assertEqual(record["deleted_old_files"], 0)
        self.assertIn("pg_dump failed", record["error"])
        self.assertEqual(list(self.work.glob("ams-*.tar.gz")), [])
        self.assertEqual(backup_job.derive_status(record["local_status"], record["nas_status"]), "failed")

    def test_derive_status(self):
        self.assertEqual(backup_job.derive_status("success", "success"), "success")
        self.assertEqual(backup_job.derive_status("success", "disabled"), "success")
        self.assertEqual(backup_job.derive_status("success", "failed"), "partial")
        self.assertEqual(backup_job.derive_status("failed", "failed"), "failed")
        self.assertEqual(backup_job.derive_status("failed", "success"), "failed")

    def test_connection_probe_writable_updates_state_and_cleans_probe(self):
        self.config_with(
            self.job,
            {
                "nas": {
                    "enabled": True,
                    "share_path": "smb://nas.local/backup/ams",
                    "username": "ams-backup",
                    "password": "secret-nas-password",
                },
            },
        )
        nas_dir = Path(self._tmp.name) / "nas-write"
        nas_dir.mkdir()
        job = FakeNASJob(
            work_dir=self.work,
            project_root=self.root,
            env_file=self.env_file,
            now_fn=lambda: self.now,
            nas_dir=nas_dir,
        )
        result = job.test_connection()
        self.assertTrue(result["ok"])
        self.assertTrue(result["connected"])
        self.assertTrue(result["writable"])
        self.assertEqual(result["share_path"], "//nas.local/backup/ams")
        self.assertNotIn("secret-nas-password", json.dumps(result))
        self.assertEqual(list(nas_dir.iterdir()), [])
        status = job.get_status()
        self.assertTrue(status["nas"]["connected"])
        self.assertTrue(status["nas"]["writable"])
        self.assertIsNone(status["nas"]["error"])
        self.assertGreater(result["free_bytes"], 0)
        self.assertGreater(result["total_bytes"], 0)
        state = json.loads(job.state_path.read_text(encoding="utf-8"))
        self.assertTrue(state["nas_connected"])
        self.assertGreater(state["nas_free_bytes"], 0)
        self.assertGreater(status["nas"]["free_bytes"], 0)

    def test_credentials_file_is_0600_and_mount_command_has_no_password(self):
        nas = {"username": "ams-backup", "password": "secret-nas-password", "domain": "WORKGROUP"}
        cred = self.job._write_nas_credentials(nas)
        try:
            self.assertEqual(stat.S_IMODE(cred.stat().st_mode), 0o600)
            text = cred.read_text(encoding="utf-8")
            self.assertIn("username=ams-backup", text)
            self.assertIn("password=secret-nas-password", text)
            command = self.job._mount_command("//nas.local/share", Path("/mnt/nas-backup"), cred)
            self.assertNotIn("secret-nas-password", " ".join(command))
            self.assertIn("vers=3.0", " ".join(command))
            self.assertIn(f"credentials={cred}", " ".join(command))
        finally:
            cred.unlink()

    # ---------- schedule + status + queue ----------

    def test_schedule_previews_use_yangon_and_cron_strings(self):
        self.job.save_config(self.job.load_config())
        self.now = datetime(2026, 12, 27, 1, 0, tzinfo=YANGON)  # Sunday 01:00 Yangon
        status = self.job.get_status()
        self.assertTrue(status["local"]["writable"])
        self.assertEqual(status["local"]["path"], str(self.work))
        self.assertFalse(status["nas"]["configured"])
        self.assertFalse(status["nas"]["connected"])
        daily = status["schedule"]["daily"]
        weekly = status["schedule"]["weekly"]
        self.assertEqual(daily["cron"], "0 2 * * *")
        self.assertEqual(daily["next_run"], "2026-12-27T02:00:00+06:30")
        self.assertEqual(daily["next_run_label"], "today 02:00")
        self.assertEqual(weekly["cron"], "0 3 * * 0")
        self.assertEqual(weekly["next_run"], "2026-12-27T03:00:00+06:30")
        self.assertEqual(weekly["next_run_label"], "today 03:00")
        self.now = datetime(2026, 12, 27, 2, 0, tzinfo=YANGON)
        status = self.job.get_status()
        self.assertEqual(status["schedule"]["daily"]["next_run"], "2026-12-28T02:00:00+06:30")
        self.assertEqual(status["schedule"]["daily"]["next_run_label"], "tomorrow 02:00")
        self.now = datetime(2026, 12, 28, 2, 30, tzinfo=YANGON)  # Monday
        status = self.job.get_status()
        self.assertEqual(status["schedule"]["weekly"]["next_run"], "2027-01-03T03:00:00+06:30")
        self.assertEqual(status["schedule"]["weekly"]["next_run_label"], "Sun in 6d 03:00")

    def test_tick_runs_daily_once_and_weekly_once(self):
        self.config_with(self.job, {"nas": {"enabled": False}})
        self.now = datetime(2026, 12, 27, 1, 59, tzinfo=YANGON)
        with self.patch_dump():
            first = self.job.tick()
        self.assertEqual(first["runs"], [])
        self.now = datetime(2026, 12, 27, 2, 0, tzinfo=YANGON)
        with self.patch_dump():
            second = self.job.tick()
        self.assertEqual([run["type"] for run in second["runs"]], ["daily"])
        with self.patch_dump():
            third = self.job.tick()
        self.assertEqual(third["runs"], [])
        state = self.job.load_state()
        self.assertEqual(state["last_daily_date"], "2026-12-27")
        self.now = datetime(2026, 12, 27, 3, 0, tzinfo=YANGON)  # Sunday 03:00
        with self.patch_dump():
            fourth = self.job.tick()
        self.assertEqual([run["type"] for run in fourth["runs"]], ["weekly"])
        with self.patch_dump():
            fifth = self.job.tick()
        self.assertEqual(fifth["runs"], [])
        state = self.job.load_state()
        self.assertEqual(state["last_weekly_week"], "2026-W52")
        self.assertEqual(len(self.job.read_runs()), 2)

    def test_queue_processes_test_connection_and_backup_now_and_reset(self):
        nas_dir = Path(self._tmp.name) / "nas-queue"
        nas_dir.mkdir()
        job = FakeNASJob(
            work_dir=self.work,
            project_root=self.root,
            env_file=self.env_file,
            now_fn=lambda: self.now,
            nas_dir=nas_dir,
        )
        cfg = backup_job.deep_merge(
            job.load_config(),
            {
                "nas": {
                    "enabled": True,
                    "share_path": "//nas.local/share",
                    "username": "ams-backup",
                    "password": "secret-nas-password",
                }
            },
        )
        job.save_config(cfg)
        job.ensure_work_dir()
        queue = job.queue_dir
        (queue / "req-test.req.json").write_text(
            json.dumps({"id": "req-test", "action": "test-connection"}), encoding="utf-8"
        )
        (queue / "req-run.req.json").write_text(
            json.dumps({"id": "req-run", "action": "backup-now", "content": "database"}), encoding="utf-8"
        )
        with self.patch_dump():
            result = job.tick()
        self.assertEqual(len(result["queue"]), 2)
        self.assertFalse(list(queue.glob("*.req.json")))
        test_res = json.loads((queue / "req-test.res.json").read_text(encoding="utf-8"))
        run_res = json.loads((queue / "req-run.res.json").read_text(encoding="utf-8"))
        self.assertTrue(test_res["ok"])
        self.assertTrue(run_res["ok"])
        self.assertEqual(run_res["run"]["type"], "manual")
        (queue / "req-reset.req.json").write_text(
            json.dumps({"id": "req-reset", "action": "reset"}), encoding="utf-8"
        )
        job.process_queue()
        reset_res = json.loads((queue / "req-reset.res.json").read_text(encoding="utf-8"))
        self.assertTrue(reset_res["ok"])
        reset_cfg = job.load_config()
        self.assertEqual(reset_cfg["nas"]["password"], "")
        self.assertEqual(reset_cfg["schedule"]["daily"]["time"], "02:00")


if __name__ == "__main__":
    unittest.main(verbosity=2)
