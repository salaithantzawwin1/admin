#!/usr/bin/env python3
"""AMS host-side Backup & NAS engine (Phase 1).

Runs on the host as a systemd-managed Python script. It reads/writes shared
files under BACKUP_WORK_DIR (default: /opt/admin/backup), creates local backup
archives, optionally uploads them to a CIFS/NAS mount, applies retention, and
records run history for the backend API.

CLI:
  backup-job.py --tick
  backup-job.py --run daily|weekly|manual [--content database|database+code]
  backup-job.py --test-connection
  backup-job.py --status

Stdlib + existing host tools only (docker/pg_dump, mount.cifs, tar, systemd).
"""
from __future__ import annotations

import argparse
import contextlib
import copy
import fnmatch
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import uuid
from datetime import date, datetime, time as dt_time, timedelta
from pathlib import Path
from typing import Any, Callable, Iterable
from zoneinfo import ZoneInfo

YANGON = ZoneInfo("Asia/Yangon")
DEFAULT_WORK_DIR = Path("/opt/admin/backup")
DEFAULT_PROJECT_ROOT = Path("/opt/admin")
DEFAULT_DB_CONTAINER = "ams-db-1"
DEFAULT_MOUNT_POINT = "/mnt/nas-backup"

# Constant exclude list from the plan. Paths are relative to the project root
# (normally /opt/admin); names are matched as any path component; *.log matches
# the file basename. Never include the active backup roots in a code archive.
EXCLUDE_PATTERNS = (
    "/opt/admin/backup",
    "/opt/admin/backups",
    "__pycache__",
    "node_modules",
    ".git",
    "venv",
    ".venv",
    "*.log",
    "tmp/",
    "cache/",
)
EXCLUDE_DIR_NAMES = {"__pycache__", "node_modules", ".git", "venv", ".venv", "tmp", "cache"}
EXCLUDE_FILE_GLOBS = ("*.log",)

WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
DAILY_RE = re.compile(r"^ams-db-daily-(\d{8})\.tar\.gz$")
WEEKLY_RE = re.compile(r"^ams-full-weekly-(\d{4})(\d{2})\.tar\.gz$")
MANUAL_RE = re.compile(r"^ams-manual-(\d{8})-(\d{6})\.tar\.gz$")

DEFAULT_CONFIG: dict[str, Any] = {
    "version": 1,
    "nas": {
        "enabled": True,
        "share_path": "",
        "mount_point": DEFAULT_MOUNT_POINT,
        "domain": "WORKGROUP",
        "username": "",
        "password": "",
        "presets": [],
    },
    "backup": {
        "keep_local": True,
        "verify_after_upload": True,
    },
    "schedule": {
        "daily": {"enabled": True, "time": "02:00", "type": "database"},
        "weekly": {"enabled": True, "day": "Sunday", "time": "03:00", "type": "database+code"},
    },
    "retention": {
        "local_days": 60,
        "nas_days": 180,
    },
}

DEFAULT_STATE: dict[str, Any] = {
    "last_daily_date": None,
    "last_weekly_week": None,
    "nas_connected": False,
    "nas_writable": False,
    "nas_error": None,
    "nas_checked_at": None,
    "nas_free_bytes": None,
    "nas_total_bytes": None,
}


class BackupError(RuntimeError):
    """Expected backup/NAS error. Messages must never contain secrets."""


def now_yangon() -> datetime:
    return datetime.now(YANGON).replace(microsecond=0)


def _aware_yangon(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=YANGON)
    return value.astimezone(YANGON)


def redact(text: str, secrets: Iterable[str] = ()) -> str:
    out = str(text)
    for secret in secrets:
        if secret:
            out = out.replace(str(secret), "[REDACTED]")
    return out


def deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    result = copy.deepcopy(base)
    for key, value in (override or {}).items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def normalize_share_path(raw: Any) -> str:
    """Accept smb://host/share[/sub] or UNC and return //host/share[/sub].

    Rejects malformed paths (missing host/share, whitespace, dot segments, or
    characters that cannot be part of a CIFS UNC share).
    """
    value = str(raw or "").strip().replace("\\", "/")
    value = re.sub(r"^smb://", "//", value, flags=re.IGNORECASE)
    if not value.startswith("//"):
        return ""
    rest = re.sub(r"/+", "/", value[2:]).strip("/")
    if not rest or any(ch.isspace() for ch in rest):
        return ""
    parts = rest.split("/")
    if len(parts) < 2:
        return ""
    if any(not part or part in (".", "..") for part in parts):
        return ""
    host = parts[0]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", host):
        return ""
    share = parts[1]
    if not re.fullmatch(r"[^/\\:*?\"<>|]+", share):
        return ""
    for sub in parts[2:]:
        if not re.fullmatch(r"[^/\\:*?\"<>|]+", sub):
            return ""
    return "//" + "/".join(parts)


def parse_nas_presets(raw: Any) -> list[dict[str, str]]:
    """Parse BACKUP_NAS_PRESETS (JSON list or CSV) into normalized presets."""
    text = str(raw or "").strip()
    if not text:
        return []
    items: list[Any]
    if text.startswith("["):
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            raise BackupError("BACKUP_NAS_PRESETS is not valid JSON") from exc
        if not isinstance(parsed, list):
            raise BackupError("BACKUP_NAS_PRESETS must be a JSON list")
        items = parsed
    else:
        items = [token.strip() for token in re.split(r"[,;\n]+", text) if token.strip()]
    presets: list[dict[str, str]] = []
    for item in items:
        if isinstance(item, str):
            path = item
            label = None
        elif isinstance(item, dict):
            path = item.get("path") or item.get("share_path") or ""
            label = item.get("label") or item.get("name") or None
        else:
            continue
        unc = normalize_share_path(path)
        if unc:
            presets.append({"label": str(label or unc), "path": unc})
    return presets


def default_config() -> dict[str, Any]:
    cfg = copy.deepcopy(DEFAULT_CONFIG)
    cfg["nas"]["presets"] = parse_nas_presets(os.environ.get("BACKUP_NAS_PRESETS", ""))
    return cfg


def parse_time(value: Any) -> tuple[int, int]:
    text = str(value or "")
    match = TIME_RE.fullmatch(text)
    if not match:
        raise ValueError(f"invalid time {text!r}; expected HH:MM")
    return int(match.group(1)), int(match.group(2))


def validate_config(cfg: dict[str, Any]) -> None:
    if not isinstance(cfg, dict):
        raise ValueError("config must be an object")
    schedule = cfg.get("schedule")
    if not isinstance(schedule, dict):
        raise ValueError("config.schedule must be an object")
    daily = schedule.get("daily", {})
    weekly = schedule.get("weekly", {})
    parse_time(daily.get("time", "02:00"))
    parse_time(weekly.get("time", "03:00"))
    if weekly.get("day", "Sunday") not in WEEKDAYS:
        raise ValueError("invalid weekly day")
    retention = cfg.get("retention", {})
    for key in ("local_days", "nas_days"):
        value = retention.get(key)
        if not isinstance(value, int) or isinstance(value, bool) or not (1 <= value <= 3650):
            raise ValueError(f"invalid retention {key}; expected 1-3650")
    nas = cfg.get("nas", {})
    if not isinstance(nas, dict):
        raise ValueError("config.nas must be an object")
    if "enabled" in nas and not isinstance(nas.get("enabled"), bool):
        raise ValueError("config.nas.enabled must be a boolean")
    mount_point = str(nas.get("mount_point") or DEFAULT_MOUNT_POINT)
    if (
        not mount_point.startswith("/")
        or mount_point == "/"
        or ".." in Path(mount_point).parts
    ):
        raise ValueError("invalid NAS mount point")
    if nas.get("share_path"):
        if not normalize_share_path(nas.get("share_path")):
            raise ValueError("invalid NAS share path")
    backup = cfg.get("backup", {})
    if not isinstance(backup, dict):
        raise ValueError("config.backup must be an object")
    for key in ("keep_local", "verify_after_upload"):
        if key in backup and not isinstance(backup.get(key), bool):
            raise ValueError(f"config.backup.{key} must be a boolean")


def parse_backup_filename(name: str) -> tuple[str, datetime] | None:
    match = DAILY_RE.fullmatch(name)
    if match:
        try:
            parsed = datetime.strptime(match.group(1), "%Y%m%d")
        except ValueError:
            return None
        return "daily", parsed.replace(tzinfo=YANGON)
    match = WEEKLY_RE.fullmatch(name)
    if match:
        try:
            iso_year, iso_week = int(match.group(1)), int(match.group(2))
            monday = date.fromisocalendar(iso_year, iso_week, 1)
        except ValueError:
            return None
        return "weekly", datetime.combine(monday, dt_time(0, 0), tzinfo=YANGON)
    match = MANUAL_RE.fullmatch(name)
    if match:
        try:
            parsed = datetime.strptime(match.group(1) + match.group(2), "%Y%m%d%H%M%S")
        except ValueError:
            return None
        return "manual", parsed.replace(tzinfo=YANGON)
    return None


def archive_filename(run_type: str, now: datetime) -> str:
    now = _aware_yangon(now)
    if run_type == "daily":
        return f"ams-db-daily-{now.strftime('%Y%m%d')}.tar.gz"
    if run_type == "weekly":
        iso = now.isocalendar()
        return f"ams-full-weekly-{iso.year}{iso.week:02d}.tar.gz"
    if run_type == "manual":
        return f"ams-manual-{now.strftime('%Y%m%d-%H%M%S')}.tar.gz"
    raise ValueError(f"unknown run type {run_type!r}")


def derive_status(local_status: str, nas_status: str) -> str:
    if local_status != "success":
        return "failed"
    if nas_status in ("success", "disabled"):
        return "success"
    return "partial"


def read_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        raise BackupError(f"environment file not found: {path.name}")
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key] = value
    return values


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def atomic_write_bytes(path: Path, data: bytes, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with open(tmp, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        with contextlib.suppress(FileNotFoundError):
            tmp.unlink()


def atomic_write_text(path: Path, text: str, mode: int = 0o600) -> None:
    atomic_write_bytes(path, text.encode("utf-8"), mode=mode)


def atomic_write_json(path: Path, data: Any, mode: int = 0o600) -> None:
    atomic_write_text(path, json.dumps(data, indent=2, sort_keys=True) + "\n", mode=mode)


class JobLogger:
    def __init__(self, path: Path, now_fn: Callable[[], datetime] = now_yangon, secrets: Iterable[str] = ()):
        self.path = Path(path)
        self.now_fn = now_fn
        self.secrets = [s for s in secrets if s]

    def add_secrets(self, *values: str) -> None:
        for value in values:
            if value and value not in self.secrets:
                self.secrets.append(str(value))

    def log(self, message: str) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        line = f"[{_aware_yangon(self.now_fn()).isoformat()}] {redact(message, self.secrets)}\n"
        with open(self.path, "a", encoding="utf-8") as handle:
            handle.write(line)
        with contextlib.suppress(OSError):
            os.chmod(self.path, 0o600)


def prune_retention(
    root: Path,
    days: int,
    now: datetime,
    keep_path: Path | None = None,
    logger: JobLogger | None = None,
) -> int:
    """Delete old allowed archives directly under root; return deleted count."""
    if days < 1:
        raise ValueError("retention days must be >= 1")
    root = Path(root)
    if not root.exists() or not root.is_dir():
        return 0
    now = _aware_yangon(now)
    cutoff = now - timedelta(days=int(days))
    root_resolved = root.resolve()
    keep_resolved = Path(keep_path).resolve() if keep_path is not None else None
    candidates: list[tuple[datetime, Path]] = []
    for entry in root.iterdir():
        if entry.is_symlink() or not entry.is_file():
            continue
        if parse_backup_filename(entry.name) is None:
            continue
        resolved = entry.resolve()
        if resolved.parent != root_resolved:
            if logger:
                logger.log(f"retention skipped unsafe path {entry.name}")
            continue
        parsed = parse_backup_filename(entry.name)
        assert parsed is not None
        candidates.append((parsed[1], entry))
    if not candidates:
        return 0
    newest_path = max(candidates, key=lambda item: (item[0], item[1].name))[1].resolve()
    deleted = 0
    for timestamp, entry in sorted(candidates, key=lambda item: (item[0], item[1].name)):
        if timestamp >= cutoff:
            continue
        resolved = entry.resolve()
        if resolved == newest_path or (keep_resolved is not None and resolved == keep_resolved):
            continue
        if resolved.parent != root_resolved:
            continue
        try:
            entry.unlink()
        except OSError as exc:
            if logger:
                logger.log(f"retention could not delete {entry.name}: {exc}")
            continue
        deleted += 1
        if logger:
            logger.log(f"retention deleted {entry.name} from {root} (older than {days} days)")
    return deleted


class BackupJob:
    def __init__(
        self,
        work_dir: Path | str | None = None,
        project_root: Path | str | None = None,
        env_file: Path | str | None = None,
        now_fn: Callable[[], datetime] | None = None,
        logger: JobLogger | None = None,
        db_container: str | None = None,
    ):
        if work_dir is None:
            work_dir = os.environ.get("BACKUP_WORK_DIR", str(DEFAULT_WORK_DIR))
        if project_root is None:
            project_root = os.environ.get("BACKUP_PROJECT_ROOT", str(DEFAULT_PROJECT_ROOT))
        if env_file is None:
            env_file = os.environ.get("BACKUP_ENV_FILE", str(Path(project_root) / ".env.prod"))
        self.work_dir = Path(work_dir).resolve()
        self.project_root = Path(project_root).resolve()
        self.env_file = Path(env_file).resolve()
        self.db_container = db_container or os.environ.get("BACKUP_DB_CONTAINER", DEFAULT_DB_CONTAINER)
        self.now_fn = now_fn or now_yangon
        self.logger = logger or JobLogger(self.work_dir / "backup.log", self.now_fn)

    @property
    def config_path(self) -> Path:
        return self.work_dir / "config.json"

    @property
    def runs_path(self) -> Path:
        return self.work_dir / "runs.jsonl"

    @property
    def state_path(self) -> Path:
        return self.work_dir / "state.json"

    @property
    def queue_dir(self) -> Path:
        return self.work_dir / "queue"

    def _now(self) -> datetime:
        return _aware_yangon(self.now_fn())

    def ensure_work_dir(self) -> None:
        if not self.work_dir.exists():
            self.work_dir.mkdir(parents=True, mode=0o700)
            with contextlib.suppress(OSError):
                os.chmod(self.work_dir, 0o700)
        elif not self.work_dir.is_dir():
            raise BackupError(f"backup work dir is not a directory: {self.work_dir}")
        if not self.queue_dir.exists():
            self.queue_dir.mkdir(parents=True, mode=0o700)
            with contextlib.suppress(OSError):
                os.chmod(self.queue_dir, 0o700)

    def load_config(self) -> dict[str, Any]:
        self.ensure_work_dir()
        defaults = default_config()
        if self.config_path.exists():
            try:
                existing = json.loads(self.config_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                raise BackupError("config.json is not valid JSON") from exc
            if not isinstance(existing, dict):
                raise BackupError("config.json must contain an object")
            cfg = deep_merge(defaults, existing)
        else:
            cfg = defaults
            atomic_write_json(self.config_path, cfg)
        env_presets = parse_nas_presets(os.environ.get("BACKUP_NAS_PRESETS", ""))
        if env_presets:
            cfg["nas"]["presets"] = env_presets
        try:
            validate_config(cfg)
        except ValueError as exc:
            raise BackupError(str(exc)) from exc
        return cfg

    def save_config(self, cfg: dict[str, Any]) -> None:
        try:
            validate_config(cfg)
        except ValueError as exc:
            raise BackupError(str(exc)) from exc
        self.ensure_work_dir()
        atomic_write_json(self.config_path, cfg)

    def reset_config(self) -> dict[str, Any]:
        cfg = default_config()
        # Presets are server-configured (env or existing config), not user
        # credentials. Reset must not drop the configured real NAS shares.
        if not cfg["nas"]["presets"]:
            try:
                existing = json.loads(self.config_path.read_text(encoding="utf-8"))
                existing_presets = existing.get("nas", {}).get("presets", [])
                if isinstance(existing_presets, list):
                    cfg["nas"]["presets"] = copy.deepcopy(existing_presets)
            except (OSError, json.JSONDecodeError, AttributeError):
                pass
        self.save_config(cfg)
        return cfg

    def load_state(self) -> dict[str, Any]:
        self.ensure_work_dir()
        state = copy.deepcopy(DEFAULT_STATE)
        if self.state_path.exists():
            try:
                data = json.loads(self.state_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                raise BackupError("state.json is not valid JSON") from exc
            if isinstance(data, dict):
                state.update(data)
        return state

    def save_state(self, state: dict[str, Any]) -> None:
        self.ensure_work_dir()
        atomic_write_json(self.state_path, state)

    def _safe_update_nas_state(
        self,
        connected: bool,
        writable: bool,
        error: str | None,
        free_bytes: int | None = None,
        total_bytes: int | None = None,
    ) -> None:
        try:
            state = self.load_state()
            state.update(
                {
                    "nas_connected": bool(connected),
                    "nas_writable": bool(writable),
                    "nas_error": error,
                    "nas_checked_at": self._now().isoformat(),
                    "nas_free_bytes": free_bytes if connected else None,
                    "nas_total_bytes": total_bytes if connected else None,
                }
            )
            self.save_state(state)
        except Exception as exc:  # state write must never hide a backup result
            self.logger.log(f"warning: could not update NAS state: {exc}")

    # ---------- backup source adapters ----------

    def dump_database(self, db_dir: Path) -> Path:
        db_dir.mkdir(parents=True, exist_ok=True)
        dump_path = db_dir / "dump.sql"
        env = read_env_file(self.env_file)
        self.logger.add_secrets(env.get("POSTGRES_PASSWORD", ""))
        user = env.get("POSTGRES_USER", "")
        database = env.get("POSTGRES_DB", "")
        if not user or not database:
            raise BackupError("POSTGRES_USER and POSTGRES_DB must be set in the env file")
        command = [
            "docker",
            "exec",
            self.db_container,
            "pg_dump",
            "-U",
            user,
            "-d",
            database,
            "--no-owner",
        ]
        with open(dump_path, "wb") as out:
            proc = subprocess.run(command, stdout=out, stderr=subprocess.PIPE)
        if proc.returncode != 0:
            detail = redact((proc.stderr or b"").decode("utf-8", errors="replace").strip(), self.logger.secrets)
            raise BackupError(f"pg_dump failed (exit {proc.returncode})" + (f": {detail[-300:]}" if detail else ""))
        tables = validate_dump_file(dump_path)
        if tables == 0:
            raise BackupError("database dump contains 0 tables")
        return dump_path

    def _should_exclude(self, path: Path, root: Path) -> bool:
        try:
            relative = path.relative_to(root)
        except ValueError:
            return True
        if not relative.parts:
            return False
        for protected in (root / "backup", root / "backups", self.work_dir):
            try:
                if path == protected or protected in path.parents:
                    return True
            except OSError:
                continue
        for part in relative.parts:
            if part in EXCLUDE_DIR_NAMES:
                return True
        if any(fnmatch.fnmatch(path.name, pattern) for pattern in EXCLUDE_FILE_GLOBS):
            return True
        return False

    def copy_code_tree(self, code_dir: Path) -> None:
        root = self.project_root
        code_dir.mkdir(parents=True, exist_ok=True)
        for dirpath, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
            current = Path(dirpath)
            kept_dirs: list[str] = []
            for name in sorted(dirnames):
                candidate = current / name
                if candidate.is_symlink() or self._should_exclude(candidate, root):
                    continue
                kept_dirs.append(name)
            dirnames[:] = kept_dirs
            for name in sorted(filenames):
                source = current / name
                if source.is_symlink() or self._should_exclude(source, root):
                    continue
                if not source.is_file():
                    continue
                relative = source.relative_to(root)
                destination = code_dir / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, destination)

    # ---------- archive + manifest ----------

    def _payload_stats(self, stage_dir: Path) -> tuple[int, str]:
        digest = hashlib.sha256()
        size = 0
        for path in sorted(stage_dir.rglob("*"), key=lambda p: p.relative_to(stage_dir).as_posix()):
            if not path.is_file() or path.is_symlink():
                continue
            relative = path.relative_to(stage_dir).as_posix()
            if relative == "manifest.json":
                continue
            digest.update(relative.encode("utf-8"))
            digest.update(b"\0")
            with open(path, "rb") as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                    size += len(chunk)
                    digest.update(chunk)
        return size, digest.hexdigest()

    def build_archive(
        self,
        stage_dir: Path,
        run_type: str,
        content: str,
        now: datetime,
        sources: list[str],
    ) -> tuple[Path, dict[str, Any]]:
        payload_size, payload_checksum = self._payload_stats(stage_dir)
        manifest: dict[str, Any] = {
            "type": run_type,
            "content": content,
            "created_at": _aware_yangon(now).isoformat(),
            "sources": list(sources),
            "size": payload_size,
            "checksum": payload_checksum,
            "payload": {"size": payload_size, "checksum": payload_checksum},
        }
        manifest_path = stage_dir / "manifest.json"
        manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        os.chmod(manifest_path, 0o600)

        target = self.work_dir / archive_filename(run_type, now)
        tmp_archive = self.work_dir / f".{target.name}.{uuid.uuid4().hex}.tmp"
        try:
            with tarfile.open(tmp_archive, "w:gz", format=tarfile.PAX_FORMAT) as archive:
                for path in sorted(stage_dir.rglob("*"), key=lambda p: p.relative_to(stage_dir).as_posix()):
                    if not (path.is_file() or path.is_dir()) or path.is_symlink():
                        continue
                    relative = path.relative_to(stage_dir).as_posix()
                    archive.add(path, arcname=relative, recursive=False)
            os.chmod(tmp_archive, 0o600)
            os.replace(tmp_archive, target)
        finally:
            with contextlib.suppress(FileNotFoundError):
                tmp_archive.unlink()
        return target, manifest

    def append_run(self, record: dict[str, Any]) -> None:
        self.ensure_work_dir()
        with open(self.runs_path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, sort_keys=True) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        with contextlib.suppress(OSError):
            os.chmod(self.runs_path, 0o600)

    def read_runs(self, limit: int = 20) -> list[dict[str, Any]]:
        if not self.runs_path.exists():
            return []
        records: list[dict[str, Any]] = []
        with open(self.runs_path, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(item, dict):
                    records.append(item)
        return list(reversed(records[-limit:])) if limit else []

    # ---------- NAS (CIFS) ----------

    def _write_nas_credentials(self, nas: dict[str, Any]) -> Path:
        fd, raw_path = tempfile.mkstemp(prefix="ams-nas-", suffix=".cred")
        path = Path(raw_path)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(f"username={nas.get('username', '')}\n")
                handle.write(f"password={nas.get('password', '')}\n")
                domain = str(nas.get("domain") or "").strip()
                if domain:
                    handle.write(f"domain={domain}\n")
                handle.flush()
                os.fsync(handle.fileno())
        except Exception:
            with contextlib.suppress(OSError):
                path.unlink()
            raise
        return path

    def _mount_command(self, unc: str, mount_point: Path, credentials: Path) -> list[str]:
        options = f"vers=3.0,credentials={credentials},file_mode=0600,dir_mode=0700"
        base = ["mount.cifs"] if os.geteuid() == 0 else ["sudo", "-n", "mount.cifs"]
        return base + [unc, str(mount_point), "-o", options]

    def _umount_command(self, mount_point: Path) -> list[str]:
        base = ["umount"] if os.geteuid() == 0 else ["sudo", "-n", "umount"]
        return base + [str(mount_point)]

    @contextlib.contextmanager
    def _nas_session(self, config: dict[str, Any]):
        nas = config.get("nas", {})
        unc = normalize_share_path(nas.get("share_path", ""))
        if not unc:
            raise BackupError("NAS share path is not configured")
        username = str(nas.get("username") or "").strip()
        password = str(nas.get("password") or "")
        if not username or not password:
            raise BackupError("NAS username or password is not configured")
        mount_point = Path(str(nas.get("mount_point") or DEFAULT_MOUNT_POINT))
        if not mount_point.is_absolute() or str(mount_point) == "/":
            raise BackupError("NAS mount point must be an absolute path other than /")
        mounted_by_us = False
        credentials: Path | None = None
        try:
            if not os.path.ismount(mount_point):
                mount_point.mkdir(parents=True, exist_ok=True)
                credentials = self._write_nas_credentials(nas)
                command = self._mount_command(unc, mount_point, credentials)
                self.logger.log(f"mounting NAS share {unc} at {mount_point}")
                proc = subprocess.run(command, capture_output=True, text=True)
                if proc.returncode != 0:
                    detail = redact((proc.stderr or proc.stdout or "").strip(), [password])
                    raise BackupError(
                        f"mount.cifs failed (exit {proc.returncode})" + (f": {detail[-300:]}" if detail else "")
                    )
                mounted_by_us = True
            yield mount_point
        finally:
            if mounted_by_us:
                try:
                    proc = subprocess.run(self._umount_command(mount_point), capture_output=True, text=True)
                    if proc.returncode != 0:
                        self.logger.log(f"warning: could not unmount {mount_point}")
                except OSError as exc:
                    self.logger.log(f"warning: could not unmount {mount_point}: {exc}")
            if credentials is not None:
                with contextlib.suppress(FileNotFoundError):
                    credentials.unlink()

    def _upload_archive(self, local_path: Path, mount_dir: Path, verify: bool = True) -> Path:
        mount_dir = Path(mount_dir)
        if not mount_dir.is_dir():
            raise BackupError("NAS mount directory is not available")
        target = mount_dir / local_path.name
        temp_target = mount_dir / f".{local_path.name}.{uuid.uuid4().hex}.tmp"
        try:
            shutil.copyfile(local_path, temp_target)
            with open(temp_target, "rb+") as handle:
                os.fsync(handle.fileno())
            if verify:
                local_hash = sha256_file(local_path)
                remote_hash = sha256_file(temp_target)
                if local_hash != remote_hash:
                    raise BackupError("NAS upload checksum mismatch")
            os.replace(temp_target, target)
        finally:
            with contextlib.suppress(FileNotFoundError):
                temp_target.unlink()
        sidecar = local_path.with_name(local_path.name + ".sha256")
        if sidecar.exists():
            remote_sidecar = mount_dir / sidecar.name
            temp_sidecar = mount_dir / f".{sidecar.name}.{uuid.uuid4().hex}.tmp"
            try:
                shutil.copyfile(sidecar, temp_sidecar)
                os.replace(temp_sidecar, remote_sidecar)
            except OSError as exc:
                self.logger.log(f"warning: could not copy checksum sidecar: {exc}")
            finally:
                with contextlib.suppress(FileNotFoundError):
                    temp_sidecar.unlink()
        return target

    def test_connection(self) -> dict[str, Any]:
        now = self._now()
        result: dict[str, Any] = {
            "ok": False,
            "connected": False,
            "writable": False,
            "message": "Connection failed",
            "checked_at": now.isoformat(),
            "share_path": "",
        }
        config = self.load_config()
        nas = config.get("nas", {})
        self.logger.add_secrets(nas.get("password", ""))
        unc = normalize_share_path(nas.get("share_path", ""))
        result["share_path"] = unc
        try:
            if not unc:
                raise BackupError("NAS share path is not configured")
            with self._nas_session(config) as mount_dir:
                mount_dir = Path(mount_dir)
                probe = mount_dir / f".ams-write-test-{uuid.uuid4().hex}"
                payload = b"AMS backup write test\n"
                try:
                    with open(probe, "xb") as handle:
                        handle.write(payload)
                        handle.flush()
                        os.fsync(handle.fileno())
                    with contextlib.suppress(OSError):
                        os.chmod(probe, 0o600)
                    if probe.read_bytes() != payload:
                        raise BackupError("NAS write test read-back failed")
                finally:
                    with contextlib.suppress(FileNotFoundError):
                        probe.unlink()
            usage = shutil.disk_usage(mount_dir)
            result.update(
                {
                    "ok": True,
                    "connected": True,
                    "writable": True,
                    "free_bytes": usage.free,
                    "total_bytes": usage.total,
                    "message": "Connection successful. Share is reachable and writable.",
                }
            )
            self._safe_update_nas_state(True, True, None, usage.free, usage.total)
        except Exception as exc:
            message = redact(str(exc), [nas.get("password", "")])
            result.update(
                {
                    "ok": False,
                    "connected": False,
                    "writable": False,
                    "free_bytes": None,
                    "total_bytes": None,
                    "message": f"Connection failed: {message}",
                }
            )
            self.logger.log(f"NAS test connection failed: {message}")
            self._safe_update_nas_state(False, False, message)
        return result

    # ---------- run backup ----------

    def run_backup(self, run_type: str, content: str | None = None) -> dict[str, Any]:
        if run_type not in ("daily", "weekly", "manual"):
            raise ValueError(f"unknown run type {run_type!r}")
        if run_type == "daily":
            content = "database"
        elif run_type == "weekly":
            content = "database+code"
        else:
            content = content or "database"
            if content not in ("database", "database+code"):
                raise ValueError(f"unknown manual content {content!r}")
        now = self._now()
        record: dict[str, Any] = {
            "id": uuid.uuid4().hex,
            "started_at": now.isoformat(),
            "finished_at": None,
            "type": run_type,
            "content": content,
            "local_status": "failed",
            "nas_status": "failed",
            "size_bytes": 0,
            "deleted_old_files": 0,
            "deleted_old_local": 0,
            "deleted_old_nas": 0,
        }
        errors: list[str] = []
        stage_dir: Path | None = None
        config: dict[str, Any] | None = None
        self.ensure_work_dir()
        try:
            config = self.load_config()
            nas = config.get("nas", {})
            self.logger.add_secrets(nas.get("password", ""))
            nas_enabled = bool(nas.get("enabled", True))
            if not nas_enabled:
                record["nas_status"] = "disabled"
            try:
                env = read_env_file(self.env_file)
                self.logger.add_secrets(env.get("POSTGRES_PASSWORD", ""))
            except BackupError:
                pass
            stage_dir = Path(tempfile.mkdtemp(prefix=".stage-", dir=self.work_dir))
            with contextlib.suppress(OSError):
                os.chmod(stage_dir, 0o700)
            db_dir = stage_dir / "db"
            db_dir.mkdir(parents=True, exist_ok=True)
            self.dump_database(db_dir)
            sources = ["database"]
            if content == "database+code":
                code_dir = stage_dir / "code"
                code_dir.mkdir(parents=True, exist_ok=True)
                self.copy_code_tree(code_dir)
                sources.append("code")
            archive_path, _manifest = self.build_archive(stage_dir, run_type, content, now, sources)
            archive_sha = sha256_file(archive_path)
            sidecar = archive_path.with_name(archive_path.name + ".sha256")
            try:
                atomic_write_text(sidecar, f"{archive_sha}  {archive_path.name}\n", mode=0o600)
            except OSError as exc:
                self.logger.log(f"warning: could not write checksum sidecar: {exc}")
            record.update(
                {
                    "filename": archive_path.name,
                    "local_path": str(archive_path),
                    "size_bytes": archive_path.stat().st_size,
                    "archive_sha256": archive_sha,
                    "local_status": "success",
                }
            )
            try:
                deleted_local = prune_retention(
                    self.work_dir,
                    int(config["retention"]["local_days"]),
                    now,
                    keep_path=archive_path,
                    logger=self.logger,
                )
                record["deleted_old_local"] = deleted_local
            except Exception as exc:
                message = redact(f"local retention warning: {exc}", self.logger.secrets)
                errors.append(message)
                self.logger.log(message)
            if nas_enabled:
                try:
                    with self._nas_session(config) as mount_dir:
                        mount_path = Path(mount_dir)
                        remote = self._upload_archive(
                            archive_path,
                            mount_path,
                            verify=bool(config.get("backup", {}).get("verify_after_upload", True)),
                        )
                        record["nas_status"] = "success"
                        record["nas_path"] = str(remote)
                        try:
                            usage = shutil.disk_usage(mount_path)
                            nas_free, nas_total = usage.free, usage.total
                        except OSError:
                            nas_free, nas_total = None, None
                        try:
                            deleted_nas = prune_retention(
                                mount_path,
                                int(config["retention"]["nas_days"]),
                                now,
                                keep_path=remote,
                                logger=self.logger,
                            )
                            record["deleted_old_nas"] = deleted_nas
                        except Exception as exc:
                            message = redact(f"NAS retention warning: {exc}", self.logger.secrets)
                            errors.append(message)
                            self.logger.log(message)
                    self._safe_update_nas_state(True, True, None, nas_free, nas_total)
                    # Keep local if the user asked to keep it, if NAS is off,
                    # or when NAS failed (handled in the except branch below).
                    keep_local = bool(config.get("backup", {}).get("keep_local", True))
                    if not keep_local:
                        try:
                            archive_path.unlink()
                            with contextlib.suppress(FileNotFoundError):
                                sidecar.unlink()
                            record["local_path"] = None
                            record["local_deleted"] = True
                            self.logger.log(f"local copy removed after NAS upload: {archive_path.name}")
                        except OSError as exc:
                            message = redact(f"could not remove local copy: {exc}", self.logger.secrets)
                            errors.append(message)
                            self.logger.log(message)
                except Exception as exc:
                    message = redact(str(exc), self.logger.secrets)
                    record["nas_status"] = "failed"
                    errors.append(f"NAS: {message}")
                    self.logger.log(f"NAS backup failed: {message}")
                    self._safe_update_nas_state(False, False, message)
        except Exception as exc:
            message = redact(str(exc), self.logger.secrets)
            record["local_status"] = "failed"
            if config is None or bool(config.get("nas", {}).get("enabled", True)):
                record["nas_status"] = "failed"
            errors.append(message)
            self.logger.log(f"backup {run_type}/{content} failed locally: {message}")
        finally:
            if stage_dir is not None:
                shutil.rmtree(stage_dir, ignore_errors=True)
            record["deleted_old_files"] = int(record.get("deleted_old_local", 0)) + int(
                record.get("deleted_old_nas", 0)
            )
            if errors:
                record["error"] = "; ".join(errors)
            record["finished_at"] = self._now().isoformat()
            try:
                self.append_run(record)
            except Exception as exc:
                self.logger.log(f"could not append run history: {exc}")
            self.logger.log(
                f"backup {run_type}/{content}: local={record['local_status']} "
                f"nas={record['nas_status']} size={record['size_bytes']} deleted={record['deleted_old_files']}"
            )
        return record

    # ---------- schedule + queue ----------

    def _next_run(self, entry: dict[str, Any], weekly: bool, now: datetime) -> tuple[datetime | None, str, str]:
        enabled = bool(entry.get("enabled", False))
        hour, minute = parse_time(entry.get("time", "02:00"))
        if not enabled:
            return None, "disabled", "disabled"
        if weekly:
            day = entry.get("day", "Sunday")
            if day not in WEEKDAYS:
                raise BackupError("invalid weekly day")
            target_weekday = WEEKDAYS.index(day)
            cron_day = (target_weekday + 1) % 7
            cron = f"{minute} {hour} * * {cron_day}"
        else:
            target_weekday = None
            cron = f"{minute} {hour} * * *"
        candidate = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if target_weekday is None:
            if candidate <= now:
                candidate += timedelta(days=1)
        else:
            days_ahead = (target_weekday - candidate.weekday()) % 7
            if days_ahead == 0 and candidate <= now:
                days_ahead = 7
            candidate += timedelta(days=days_ahead)
        day_diff = (candidate.date() - now.date()).days
        short_days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
        if day_diff == 0:
            label = "today"
        elif day_diff == 1:
            label = "tomorrow"
        else:
            label = f"{short_days[candidate.weekday()]} in {day_diff}d"
        return candidate, f"{label} {candidate.strftime('%H:%M')}", cron

    def schedule_previews(self, config: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
        now = _aware_yangon(now or self._now())
        schedule = config.get("schedule", {})
        previews: dict[str, Any] = {}
        for key, weekly in (("daily", False), ("weekly", True)):
            entry = schedule.get(key, {})
            next_dt, label, cron = self._next_run(entry, weekly, now)
            previews[key] = {
                "enabled": bool(entry.get("enabled", False)),
                "time": entry.get("time"),
                "day": entry.get("day") if weekly else None,
                "type": entry.get("type"),
                "cron": cron,
                "next_run": next_dt.isoformat() if next_dt else None,
                "next_run_label": label,
            }
        return previews

    def process_queue(self) -> list[dict[str, Any]]:
        self.ensure_work_dir()
        results: list[dict[str, Any]] = []
        for request_path in sorted(self.queue_dir.glob("*.req.json")):
            request_id = request_path.name[: -len(".req.json")]
            result: dict[str, Any] = {"id": request_id, "ok": False}
            try:
                request = json.loads(request_path.read_text(encoding="utf-8"))
                if not isinstance(request, dict):
                    raise ValueError("queue request must be an object")
                if request.get("id"):
                    result["id"] = str(request["id"])
                action = str(request.get("action") or "").replace("_", "-")
                result["action"] = action
                if action == "test-connection":
                    test_result = self.test_connection()
                    result.update(test_result)
                    result["ok"] = bool(test_result.get("ok"))
                elif action == "backup-now":
                    content = request.get("content") or "database"
                    run = self.run_backup("manual", str(content))
                    result["ok"] = run.get("local_status") == "success"
                    result["run"] = run
                elif action == "reset":
                    self.reset_config()
                    result["ok"] = True
                    result["message"] = "Configuration reset to defaults"
                else:
                    raise ValueError(f"unknown backup queue action {action!r}")
            except Exception as exc:
                result["ok"] = False
                result["message"] = redact(str(exc), self.logger.secrets)
                result["error"] = result["message"]
            result["completed_at"] = self._now().isoformat()
            try:
                atomic_write_json(self.queue_dir / f"{request_id}.res.json", result)
            except Exception as exc:
                self.logger.log(f"could not write queue result {request_id}: {exc}")
            with contextlib.suppress(FileNotFoundError):
                request_path.unlink()
            results.append(result)
        return results

    def tick(self) -> dict[str, Any]:
        self.ensure_work_dir()
        now = self._now()
        results: dict[str, Any] = {"queue": self.process_queue(), "runs": []}
        config = self.load_config()
        state = self.load_state()
        schedule = config.get("schedule", {})
        changed = False
        daily = schedule.get("daily", {})
        if daily.get("enabled"):
            hour, minute = parse_time(daily.get("time", "02:00"))
            due_at = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
            today = now.date().isoformat()
            if now >= due_at and state.get("last_daily_date") != today:
                record = self.run_backup("daily", "database")
                state["last_daily_date"] = today
                changed = True
                results["runs"].append(record)
        weekly = schedule.get("weekly", {})
        if weekly.get("enabled"):
            hour, minute = parse_time(weekly.get("time", "03:00"))
            day = weekly.get("day", "Sunday")
            if day not in WEEKDAYS:
                raise BackupError("invalid weekly day")
            due_at = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
            iso = now.isocalendar()
            week_key = f"{iso.year}-W{iso.week:02d}"
            if now.weekday() == WEEKDAYS.index(day) and now >= due_at and state.get("last_weekly_week") != week_key:
                record = self.run_backup("weekly", "database+code")
                state["last_weekly_week"] = week_key
                changed = True
                results["runs"].append(record)
        if changed:
            self.save_state(state)
        return results

    # ---------- status ----------

    def get_status(self) -> dict[str, Any]:
        self.ensure_work_dir()
        config = self.load_config()
        state = self.load_state()
        now = self._now()
        usage = shutil.disk_usage(self.work_dir)
        nas = config.get("nas", {})
        unc = normalize_share_path(nas.get("share_path", ""))
        configured = bool(unc)
        enabled = bool(nas.get("enabled", True))
        if not enabled:
            connected = False
            writable = False
            nas_error = None
        elif not configured:
            connected = False
            writable = False
            nas_error = "NAS share path is not configured"
        else:
            connected = bool(state.get("nas_connected"))
            writable = bool(state.get("nas_writable")) and connected
            nas_error = state.get("nas_error")
        nas_free = state.get("nas_free_bytes") if connected else None
        nas_total = state.get("nas_total_bytes") if connected else None
        return {
            "checked_at": now.isoformat(),
            "local": {
                "path": str(self.work_dir),
                "free_bytes": usage.free,
                "total_bytes": usage.total,
                "writable": os.access(self.work_dir, os.W_OK),
            },
            "nas": {
                "enabled": enabled,
                "share_path": unc,
                "mount_point": nas.get("mount_point") or DEFAULT_MOUNT_POINT,
                "configured": configured,
                "connected": connected,
                "writable": writable,
                "free_bytes": nas_free,
                "total_bytes": nas_total,
                "checked_at": state.get("nas_checked_at"),
                "error": nas_error,
                "presets": nas.get("presets", []),
            },
            "schedule": self.schedule_previews(config, now),
            "retention": config.get("retention", {}),
            "backup": config.get("backup", {}),
        }


def validate_dump_file(path: Path) -> int:
    """Return table count; require the complete marker in the last 10 lines."""
    from collections import deque

    tail: deque[str] = deque(maxlen=10)
    tables = 0
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            stripped = line.rstrip("\r\n")
            tail.append(stripped)
            if stripped.startswith("CREATE TABLE"):
                tables += 1
    if "PostgreSQL database dump complete" not in "\n".join(tail):
        raise BackupError("dump is incomplete (missing PostgreSQL complete marker)")
    return tables


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="AMS host-side Backup & NAS engine (Phase 1)")
    parser.add_argument("--tick", action="store_true", help="process queue and run due Yangon schedules")
    parser.add_argument("--run", choices=["daily", "weekly", "manual"], help="run one backup")
    parser.add_argument("--content", choices=["database", "database+code"], help="manual backup content")
    parser.add_argument("--test-connection", action="store_true", help="test NAS reachability and writability")
    parser.add_argument("--status", action="store_true", help="print JSON status (local/NAS/schedule previews)")
    args = parser.parse_args(argv)
    if not (args.tick or args.run or args.test_connection or args.status):
        parser.print_help()
        return 2
    job = BackupJob()
    try:
        if args.tick:
            print(json.dumps(job.tick(), sort_keys=True, ensure_ascii=False))
            return 0
        if args.run:
            record = job.run_backup(args.run, args.content)
            print(json.dumps(record, sort_keys=True, ensure_ascii=False))
            return 0 if record.get("local_status") == "success" else 1
        if args.test_connection:
            result = job.test_connection()
            print(json.dumps(result, sort_keys=True, ensure_ascii=False))
            return 0 if result.get("ok") else 1
        if args.status:
            print(json.dumps(job.get_status(), sort_keys=True, ensure_ascii=False, indent=2))
            return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": redact(str(exc), job.logger.secrets)}, ensure_ascii=False), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
