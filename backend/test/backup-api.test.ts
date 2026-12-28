/**
 * Phase 2 Backup & NAS API tests.
 *
 * Runs the real BackupService/BackupController against a temp BACKUP_WORK_DIR,
 * with a spy AuditService and a fake scheduler that answers queue files exactly
 * like scripts/server/backup-job.py. No database, no NAS and no systemd needed.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/backup-api.test.ts
 */
import 'reflect-metadata';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BadRequestException, HttpException } = require('@nestjs/common');
const { APP_GUARD } = require('@nestjs/core');
const { HTTP_CODE_METADATA } = require('@nestjs/common/constants');
const { validate } = require('class-validator');
const { plainToInstance } = require('class-transformer');
const { RoleName } = require('@prisma/client');

const {
  BackupService,
  defaultBackupConfig,
  normalizeSharePath,
  parseNasPresets,
} = require('../src/backup/backup.service');
const { BackupController } = require('../src/backup/backup.controller');
const { BackupModule } = require('../src/backup/backup.module');
const {
  UpdateBackupScheduleDto,
  UpdateBackupConfigDto,
  RunBackupDto,
} = require('../src/backup/backup.dto');
const { AppModule } = require('../src/app.module');
const { RolesGuard, ROLES_KEY } = require('../src/auth/roles.decorator');
const { JwtAuthGuard } = require('../src/auth/jwt-auth.guard');
const { IS_PUBLIC_KEY } = require('../src/auth/public.decorator');

let passed = 0;
const failures: string[] = [];
const queue: [string, () => unknown][] = [];
function test(name: string, fn: () => unknown) {
  queue.push([name, fn]);
}

const ACTOR = { userId: 'u-admin', username: 'admin1' };
const REQ = { user: { id: ACTOR.userId, username: ACTOR.username } };
const NOW = new Date('2026-12-27T18:30:00Z'); // 2026-12-28 01:00 Asia/Yangon (Monday)
const tempRoots: string[] = [];

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-backup-api-'));
  tempRoots.push(root);
  const workDir = path.join(root, 'backup');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  process.env.BACKUP_WORK_DIR = workDir;
  delete process.env.BACKUP_NAS_PRESETS;
  delete process.env.BACKUP_QUEUE_TIMEOUT_MS;
  delete process.env.BACKUP_QUEUE_POLL_MS;
  const audits: any[] = [];
  const audit = { log: async (entry: any) => audits.push(entry) };
  const svc = new BackupService(audit);
  (svc as any).nowFn = () => NOW;
  const ctl = new BackupController(svc);
  return { root, workDir, audits, svc, ctl };
}

function seedConfig(workDir: string, overrides: Record<string, any> = {}) {
  const cfg = defaultBackupConfig();
  Object.assign(cfg.nas, {
    enabled: true,
    share_path: '//192.168.100.250/backup',
    username: 'ams-backup',
    password: 'secret-nas-pass',
    presets: [{ label: 'Primary NAS', path: '//192.168.100.250/backup' }],
  });
  const merge = (target: any, src: any) => {
    for (const key of Object.keys(src || {})) {
      if (src[key] && typeof src[key] === 'object' && !Array.isArray(src[key])) {
        target[key] = target[key] && typeof target[key] === 'object' ? target[key] : {};
        merge(target[key], src[key]);
      } else {
        target[key] = src[key];
      }
    }
  };
  merge(cfg, overrides);
  const file = path.join(workDir, 'config.json');
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return cfg;
}

function seedState(workDir: string, state: Record<string, any>) {
  fs.writeFileSync(path.join(workDir, 'state.json'), `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

function startResponder(queueDir: string, handler: (request: any) => any) {
  const timer = setInterval(() => {
    if (!fs.existsSync(queueDir)) return;
    for (const name of fs.readdirSync(queueDir).filter((f: string) => f.endsWith('.req.json'))) {
      const reqPath = path.join(queueDir, name);
      let request: any;
      try {
        request = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
      } catch {
        continue;
      }
      const id = request.id || name.replace(/\.req\.json$/, '');
      const result = handler(request);
      const tmp = path.join(queueDir, `${id}.res.json.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(result));
      fs.renameSync(tmp, path.join(queueDir, `${id}.res.json`));
      try {
        fs.unlinkSync(reqPath);
      } catch {
        /* service may already have cleaned it */
      }
    }
  }, 10);
  return () => clearInterval(timer);
}

async function expectHttpError(fn: () => unknown, status: number, contains?: string) {
  let caught: any = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected an HTTP exception');
  assert.ok(caught instanceof HttpException, `expected HttpException, got ${caught}`);
  assert.strictEqual(caught.getStatus(), status, `status ${caught.getStatus()} !== ${status}`);
  const body = caught.getResponse();
  assert.ok(body && typeof body === 'object' && typeof body.error === 'string', `body: ${JSON.stringify(body)}`);
  if (contains) assert.ok(body.error.includes(contains), `error "${body.error}" does not include "${contains}"`);
  return body;
}

// ---------------------------------------------------------------- config helpers

test('share paths normalize smb:// and UNC, and reject malformed paths', () => {
  assert.strictEqual(normalizeSharePath('smb://192.168.100.250/backup'), '//192.168.100.250/backup');
  assert.strictEqual(normalizeSharePath('SMB://192.168.100.250//backup/ams/'), '//192.168.100.250/backup/ams');
  assert.strictEqual(normalizeSharePath('\\\\192.168.100.250\\backup\\ams'), '//192.168.100.250/backup/ams');
  assert.strictEqual(normalizeSharePath('//192.168.100.250/share'), '//192.168.100.250/share');
  for (const bad of ['', 'smb://onlyhost', '//host', 'http://host/share', '//host/share/../x', '//host/share name/x', '//bad host/share']) {
    assert.strictEqual(normalizeSharePath(bad), '', bad);
  }
});

test('NAS presets parse from JSON/CSV and the real NAS IP is preserved', () => {
  const raw = JSON.stringify([
    { label: 'Primary NAS', path: 'smb://192.168.100.250/backup' },
    { label: 'Bad', path: 'not-a-path' },
  ]);
  assert.deepStrictEqual(parseNasPresets(raw), [
    { label: 'Primary NAS', path: '//192.168.100.250/backup' },
  ]);
  assert.deepStrictEqual(parseNasPresets('smb://192.168.100.250/backup, //192.168.100.250/archive'), [
    { label: '//192.168.100.250/backup', path: '//192.168.100.250/backup' },
    { label: '//192.168.100.250/archive', path: '//192.168.100.250/archive' },
  ]);
  assert.throws(() => parseNasPresets('[bad json'), /BACKUP_NAS_PRESETS/);
});

// ---------------------------------------------------------------- GET config/status/schedule

test('GET /config returns masked password, local/NAS status and Yangon previews', () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  seedState(workDir, {
    nas_connected: true,
    nas_writable: true,
    nas_error: null,
    nas_checked_at: '2026-12-28T00:45:00+06:30',
    nas_free_bytes: 123456,
    nas_total_bytes: 999999,
  });
  const cfg = ctl.getConfig();
  const text = JSON.stringify(cfg);
  assert.ok(!text.includes('secret-nas-pass'), 'password must never be returned');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(cfg.nas, 'password'), false);
  assert.strictEqual(cfg.nas.hasPassword, true);
  assert.strictEqual(cfg.nas.share_path, '//192.168.100.250/backup');
  assert.strictEqual(cfg.nas.connected, true);
  assert.strictEqual(cfg.nas.writable, true);
  assert.strictEqual(cfg.nas.free_bytes, 123456);
  assert.strictEqual(cfg.nas.total_bytes, 999999);
  assert.strictEqual(cfg.nas.checked_at, '2026-12-28T00:45:00+06:30');
  assert.deepStrictEqual(cfg.nas.presets, [{ label: 'Primary NAS', path: '//192.168.100.250/backup' }]);
  assert.strictEqual(cfg.local.path, workDir);
  assert.strictEqual(cfg.local.writable, true);
  assert.ok(cfg.local.free_bytes > 0);
  assert.strictEqual(cfg.backup.keep_local, true);
  assert.strictEqual(cfg.backup.verify_after_upload, true);
  assert.strictEqual(cfg.previews.daily.cron, '0 2 * * *');
  assert.strictEqual(cfg.previews.daily.next_run, '2026-12-28T02:00:00+06:30');
  assert.strictEqual(cfg.previews.daily.next_run_label, 'today 02:00');
  assert.strictEqual(cfg.previews.weekly.cron, '0 3 * * 0');
  assert.strictEqual(cfg.previews.weekly.next_run, '2027-01-03T03:00:00+06:30');
  assert.strictEqual(cfg.previews.weekly.next_run_label, 'Sun in 6d 03:00');
  // /status is the same live payload for the status bar.
  assert.deepStrictEqual(ctl.getStatus(), cfg);
});

test('GET /config default state reports unconfigured NAS without failing', () => {
  const { workDir, ctl } = setup();
  const cfg = ctl.getConfig();
  assert.strictEqual(cfg.nas.enabled, true);
  assert.strictEqual(cfg.nas.share_path, '');
  assert.strictEqual(cfg.nas.configured, false);
  assert.strictEqual(cfg.nas.connected, false);
  assert.strictEqual(cfg.nas.error, 'NAS share path is not configured');
  assert.strictEqual(cfg.nas.hasPassword, false);
  assert.strictEqual(cfg.local.writable, true);
});

test('GET /config reports disabled NAS as grey/no error and state failures as error', () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir, { nas: { enabled: false } });
  let cfg = ctl.getConfig();
  assert.strictEqual(cfg.nas.enabled, false);
  assert.strictEqual(cfg.nas.error, null);
  assert.strictEqual(cfg.nas.connected, false);
  seedConfig(workDir);
  seedState(workDir, { nas_connected: false, nas_writable: false, nas_error: 'mount.cifs failed' });
  cfg = ctl.getConfig();
  assert.strictEqual(cfg.nas.enabled, true);
  assert.strictEqual(cfg.nas.connected, false);
  assert.strictEqual(cfg.nas.writable, false);
  assert.strictEqual(cfg.nas.error, 'mount.cifs failed');
  assert.strictEqual(cfg.nas.free_bytes, null);
});

test('env BACKUP_NAS_PRESETS overrides presets and is never password data', () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  process.env.BACKUP_NAS_PRESETS = '[{"label":"Real NAS","path":"smb://192.168.100.250/backup"}]';
  const cfg = ctl.getConfig();
  assert.deepStrictEqual(cfg.nas.presets, [{ label: 'Real NAS', path: '//192.168.100.250/backup' }]);
  delete process.env.BACKUP_NAS_PRESETS;
});

test('GET /schedule returns the exact required shape and defaults', () => {
  const { ctl } = setup();
  assert.deepStrictEqual(ctl.getSchedule(), {
    daily: { enabled: true, time: '02:00', type: 'database' },
    weekly: { enabled: true, day: 'Sunday', time: '03:00', type: 'database+code' },
    retention: { local_days: 60, nas_days: 180 },
  });
});

// ---------------------------------------------------------------- schedule writes

test('PATCH /schedule validates, writes atomically, audits and returns updated previews', async () => {
  const { workDir, audits, svc, ctl } = setup();
  seedConfig(workDir);
  const updated = await ctl.updateSchedule(
    {
      daily: { enabled: false, time: '04:15', type: 'database' },
      weekly: { enabled: true, day: 'Friday', time: '05:30', type: 'database+code' },
      retention: { local_days: 30, nas_days: 90 },
    },
    REQ,
  );
  assert.deepStrictEqual(updated, {
    daily: { enabled: false, time: '04:15', type: 'database' },
    weekly: { enabled: true, day: 'Friday', time: '05:30', type: 'database+code' },
    retention: { local_days: 30, nas_days: 90 },
  });
  const onDisk = JSON.parse(fs.readFileSync(path.join(workDir, 'config.json'), 'utf8'));
  assert.deepStrictEqual(onDisk.schedule, {
    daily: { enabled: false, time: '04:15', type: 'database' },
    weekly: { enabled: true, day: 'Friday', time: '05:30', type: 'database+code' },
  });
  assert.strictEqual(onDisk.retention.local_days, 30);
  assert.strictEqual(onDisk.retention.nas_days, 90);
  const stat = fs.statSync(path.join(workDir, 'config.json'));
  assert.strictEqual(stat.mode & 0o777, 0o600);
  const leftovers = fs.readdirSync(workDir).filter((f: string) => f.endsWith('.tmp'));
  assert.deepStrictEqual(leftovers, []);
  assert.strictEqual(audits.length, 1);
  assert.strictEqual(audits[0].action, 'BACKUP_SCHEDULE_UPDATED');
  assert.strictEqual(audits[0].module, 'BACKUP');
  assert.strictEqual(audits[0].userId, ACTOR.userId);
  assert.strictEqual(audits[0].username, ACTOR.username);
  assert.strictEqual(audits[0].oldValue.daily.time, '02:00');
  assert.strictEqual(audits[0].newValue.daily.time, '04:15');
  assert.ok(!JSON.stringify(audits[0]).includes('secret-nas-pass'));
  const cfg = svc.getConfig();
  assert.strictEqual(cfg.previews.daily.next_run_label, 'disabled');
  assert.strictEqual(cfg.previews.weekly.cron, '30 5 * * 5');
  assert.strictEqual(cfg.previews.weekly.next_run, '2027-01-01T05:30:00+06:30');
});

test('PATCH /schedule rejects invalid time, day and retention (400 {error})', async () => {
  const { ctl } = setup();
  await expectHttpError(() => ctl.updateSchedule({ daily: { time: '25:00' } }, REQ), 400, 'HH:MM');
  await expectHttpError(() => ctl.updateSchedule({ weekly: { day: 'Funday' } }, REQ), 400, 'Monday');
  await expectHttpError(() => ctl.updateSchedule({ retention: { local_days: 0 } }, REQ), 400, '1 and 3650');
  await expectHttpError(() => ctl.updateSchedule({ retention: { nas_days: 3651 } }, REQ), 400, '1 and 3650');
  await expectHttpError(() => ctl.updateSchedule({ daily: { type: 'database+code' } } as any, REQ), 400, 'database');
});

test('DTO validation catches invalid schedule/config/run shapes', async () => {
  const badSchedule = plainToInstance(UpdateBackupScheduleDto, {
    daily: { time: '2:00' },
    weekly: { day: 'Funday', time: '99:99' },
    retention: { local_days: 0 },
    extra: true,
  });
  const scheduleErrors = await validate(badSchedule, { whitelist: true, forbidNonWhitelisted: true });
  assert.ok(scheduleErrors.length > 0, 'invalid schedule DTO must fail validation');
  const badConfig = plainToInstance(UpdateBackupConfigDto, { nas: { enabled: 'yes' }, bogus: 1 });
  const configErrors = await validate(badConfig, { whitelist: true, forbidNonWhitelisted: true });
  assert.ok(configErrors.length > 0, 'invalid config DTO must fail validation');
  const presetConfig = plainToInstance(UpdateBackupConfigDto, {
    nas: { presets: [{ label: 'Evil', path: '//evil/share' }] },
  });
  const presetErrors = await validate(presetConfig, { whitelist: true, forbidNonWhitelisted: true });
  assert.ok(presetErrors.length > 0, 'clients must not be able to overwrite server presets');
  const badRun = plainToInstance(RunBackupDto, { content: 'code' });
  const runErrors = await validate(badRun);
  assert.ok(runErrors.length > 0, 'invalid run content must fail validation');
  const goodRun = plainToInstance(RunBackupDto, {});
  assert.strictEqual((await validate(goodRun)).length, 0);
});

// ---------------------------------------------------------------- config writes + masking

test('PATCH /config normalizes smb://, keeps password when omitted/empty, masks response and audits safely', async () => {
  const { workDir, audits, ctl } = setup();
  const created = await ctl.updateConfig(
    {
      nas: {
        enabled: true,
        share_path: 'smb://192.168.100.250/backup',
        mount_point: '/mnt/nas-backup',
        domain: 'WORKGROUP',
        username: 'ams-backup',
        password: 'secret-nas-pass',
      },
      backup: { keep_local: false, verify_after_upload: true },
    },
    REQ,
  );
  assert.strictEqual(created.nas.share_path, '//192.168.100.250/backup');
  assert.strictEqual(created.nas.hasPassword, true);
  assert.strictEqual(created.backup.keep_local, false);
  assert.ok(!JSON.stringify(created).includes('secret-nas-pass'));
  assert.ok(!Object.prototype.hasOwnProperty.call(created.nas, 'password'));
  let onDisk = JSON.parse(fs.readFileSync(path.join(workDir, 'config.json'), 'utf8'));
  assert.strictEqual(onDisk.nas.share_path, '//192.168.100.250/backup');
  assert.strictEqual(onDisk.nas.password, 'secret-nas-pass');

  // Omitted / empty password keeps the saved credential.
  const kept = await ctl.updateConfig({ nas: { username: 'ams-backup', password: '' }, backup: { keep_local: true } }, REQ);
  assert.strictEqual(kept.nas.hasPassword, true);
  onDisk = JSON.parse(fs.readFileSync(path.join(workDir, 'config.json'), 'utf8'));
  assert.strictEqual(onDisk.nas.password, 'secret-nas-pass');
  assert.strictEqual(onDisk.backup.keep_local, true);

  // Explicit new password replaces the old one.
  const replaced = await ctl.updateConfig({ nas: { password: 'new-secret-pass' } }, REQ);
  assert.strictEqual(replaced.nas.hasPassword, true);
  onDisk = JSON.parse(fs.readFileSync(path.join(workDir, 'config.json'), 'utf8'));
  assert.strictEqual(onDisk.nas.password, 'new-secret-pass');
  assert.ok(!JSON.stringify(replaced).includes('new-secret-pass'));

  assert.strictEqual(audits.length, 3);
  for (const entry of audits) {
    assert.strictEqual(entry.action, 'BACKUP_CONFIG_UPDATED');
    assert.strictEqual(entry.module, 'BACKUP');
    const text = JSON.stringify(entry);
    assert.ok(!text.includes('secret-nas-pass'), 'old password leaked in audit');
    assert.ok(!text.includes('new-secret-pass'), 'new password leaked in audit');
    assert.strictEqual(entry.oldValue.nas.hasPassword !== undefined, true);
  }
  assert.strictEqual(audits[0].newValue.nas.hasPassword, true);
  assert.strictEqual(audits[2].oldValue.nas.hasPassword, true);
});

test('PATCH /config rejects invalid share path, mount point, retention and missing NAS credentials', async () => {
  const { ctl } = setup();
  await expectHttpError(() => ctl.updateConfig({ nas: { share_path: 'smb://onlyhost' } }, REQ), 400, 'valid SMB/CIFS path');
  await expectHttpError(
    () => ctl.updateConfig({ nas: { share_path: '//192.168.100.250/backup', username: 'u', password: 'p' }, retention: { local_days: 0 } }, REQ),
    400,
    '1 and 3650',
  );
  await expectHttpError(
    () => ctl.updateConfig({ nas: { share_path: '//192.168.100.250/backup', username: 'u', password: 'p', mount_point: 'relative/path' } }, REQ),
    400,
    'absolute path',
  );
  await expectHttpError(
    () => ctl.updateConfig({ nas: { enabled: true, share_path: '//192.168.100.250/backup', username: 'u' } }, REQ),
    400,
    'Password is required',
  );
  // Disabling NAS allows saving without credentials.
  const disabled = await ctl.updateConfig({ nas: { enabled: false } }, REQ);
  assert.strictEqual(disabled.nas.enabled, false);
  assert.strictEqual(disabled.nas.hasPassword, false);
});

test('PATCH /config clears stale NAS status when connection settings change', async () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  seedState(workDir, {
    nas_connected: true,
    nas_writable: true,
    nas_error: null,
    nas_checked_at: '2026-12-28T00:45:00+06:30',
    nas_free_bytes: 123456,
    nas_total_bytes: 999999,
    last_daily_date: '2026-12-28',
  });
  const kept = await ctl.updateConfig({ backup: { keep_local: false } }, REQ);
  assert.strictEqual(kept.nas.connected, true, 'unrelated save keeps last NAS status');
  const changed = await ctl.updateConfig(
    { nas: { share_path: '//192.168.100.250/archive' } },
    REQ,
  );
  assert.strictEqual(changed.nas.connected, false);
  assert.strictEqual(changed.nas.writable, false);
  assert.strictEqual(changed.nas.free_bytes, null);
  assert.strictEqual(changed.nas.checked_at, null);
  const state = JSON.parse(fs.readFileSync(path.join(workDir, 'state.json'), 'utf8'));
  assert.strictEqual(state.nas_connected, false);
  assert.strictEqual(state.last_daily_date, '2026-12-28');
});

test('PATCH /config preserves server presets across normal saves', async () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  const cfg = await ctl.updateConfig({ nas: { username: 'ams-backup' } }, REQ);
  assert.deepStrictEqual(cfg.nas.presets, [{ label: 'Primary NAS', path: '//192.168.100.250/backup' }]);
  const onDisk = JSON.parse(fs.readFileSync(path.join(workDir, 'config.json'), 'utf8'));
  assert.deepStrictEqual(onDisk.nas.presets, [{ label: 'Primary NAS', path: '//192.168.100.250/backup' }]);
});

// ---------------------------------------------------------------- history

test('GET /history returns last 20 newest first with exact keys, split counters and redacted error', () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  const lines: string[] = [];
  for (let i = 1; i <= 25; i++) {
    const record: any = {
      id: `run-${i}`,
      started_at: `2026-12-${String(Math.min(27, i)).padStart(2, '0')}T02:00:00+06:30`,
      finished_at: '2026-12-27T02:01:00+06:30',
      type: i % 7 === 0 ? 'weekly' : 'daily',
      content: i % 7 === 0 ? 'database+code' : 'database',
      local_status: 'success',
      nas_status: i === 25 ? 'failed' : 'success',
      size_bytes: i * 1000,
      deleted_old_files: 0,
      filename: `ams-db-daily-202612${String(i).padStart(2, '0')}.tar.gz`,
      local_path: '/opt/admin/backup/x.tar.gz',
      nas_path: '/mnt/nas-backup/x.tar.gz',
      archive_sha256: 'abc',
    };
    if (i === 24) {
      record.deleted_old_local = 1;
      record.deleted_old_nas = 2;
      record.deleted_old_files = 3;
    }
    if (i === 25) {
      record.error = 'NAS: secret-nas-pass mount failed';
    }
    lines.push(JSON.stringify(record));
  }
  lines.splice(5, 0, 'not-json');
  lines.push('[]');
  fs.writeFileSync(path.join(workDir, 'runs.jsonl'), `${lines.join('\n')}\n`, { mode: 0o600 });
  const rows = ctl.getHistory();
  assert.strictEqual(rows.length, 20);
  assert.strictEqual(rows[0].id, 'run-25');
  assert.strictEqual(rows[19].id, 'run-6');
  assert.strictEqual(rows[0].nas_status, 'failed');
  assert.strictEqual(rows[0].filename, 'ams-db-daily-20261225.tar.gz');
  assert.strictEqual(rows[0].finished_at, '2026-12-27T02:01:00+06:30');
  assert.strictEqual(rows[0].archive_sha256, 'abc');
  assert.strictEqual(rows[0].error.includes('secret-nas-pass'), false);
  assert.ok(rows[0].error.includes('[REDACTED]'));
  const allowed = new Set([
    'id', 'started_at', 'type', 'content', 'local_status', 'nas_status', 'size_bytes',
    'deleted_old_files', 'deleted_old_local', 'deleted_old_nas', 'error',
    'filename', 'finished_at', 'archive_sha256',
  ]);
  for (const row of rows) {
    for (const key of Object.keys(row)) assert.ok(allowed.has(key), `unexpected history key ${key}`);
  }
  assert.strictEqual(rows[1].id, 'run-24');
  assert.strictEqual(rows[1].deleted_old_local, 1);
  assert.strictEqual(rows[1].deleted_old_nas, 2);
  assert.strictEqual(rows[1].deleted_old_files, 3);
  assert.strictEqual(rows[2].id, 'run-23');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(rows[2], 'deleted_old_local'), false);
  const required = ['id', 'started_at', 'type', 'content', 'local_status', 'nas_status', 'size_bytes', 'deleted_old_files'];
  assert.deepStrictEqual(Object.keys(rows[0]).slice(0, required.length), required);
});

test('GET /history treats null/empty counters as missing instead of zero-like garbage', () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  const record = {
    id: 'run-null',
    started_at: '2026-12-27T02:00:00+06:30',
    type: 'daily',
    content: 'database',
    local_status: 'success',
    nas_status: 'disabled',
    size_bytes: null,
    deleted_old_files: null,
    deleted_old_local: null,
    deleted_old_nas: 2,
  };
  fs.writeFileSync(path.join(workDir, 'runs.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  const rows = ctl.getHistory();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].size_bytes, 0);
  assert.strictEqual(rows[0].deleted_old_files, 2);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(rows[0], 'deleted_old_local'), false);
  assert.strictEqual(rows[0].deleted_old_nas, 2);
});

test('GET /history returns [] when runs.jsonl is missing', () => {
  const { ctl } = setup();
  assert.deepStrictEqual(ctl.getHistory(), []);
});

test('GET /history paginated returns an empty page when runs.jsonl is missing', () => {
  const { ctl, svc } = setup();
  assert.deepStrictEqual(svc.getHistoryPage({ page: 1, pageSize: 20 }), {
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
  });
  assert.deepStrictEqual(ctl.getHistory('1', '20'), {
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
  });
});

test('GET /history paginates all runs newest first and filters before paging', () => {
  const { workDir, ctl, svc } = setup();
  seedConfig(workDir);
  const lines: string[] = [];
  for (let i = 1; i <= 45; i++) {
    lines.push(
      JSON.stringify({
        id: `run-${i}`,
        started_at: `2026-12-28T02:${String(i % 60).padStart(2, '0')}:00+06:30`,
        type: i % 7 === 0 ? 'weekly' : 'daily',
        content: i % 7 === 0 ? 'database+code' : 'database',
        local_status: 'success',
        nas_status: i % 5 === 0 ? 'failed' : 'success',
        size_bytes: i * 1000,
        deleted_old_files: 0,
        filename: `ams-db-daily-2026${String(i).padStart(4, '0')}.tar.gz`,
        archive_sha256: `hash-${i}`,
      }),
    );
  }
  fs.writeFileSync(path.join(workDir, 'runs.jsonl'), `${lines.join('\n')}\n`, { mode: 0o600 });

  const page1 = svc.getHistoryPage({ page: 1, pageSize: 20 });
  assert.strictEqual(page1.total, 45);
  assert.strictEqual(page1.page, 1);
  assert.strictEqual(page1.pageSize, 20);
  assert.strictEqual(page1.items.length, 20);
  assert.strictEqual(page1.items[0].id, 'run-45');
  assert.strictEqual(page1.items[19].id, 'run-26');

  const page2 = svc.getHistoryPage({ page: 2, pageSize: 20 });
  assert.strictEqual(page2.items.length, 20);
  assert.strictEqual(page2.items[0].id, 'run-25');
  assert.strictEqual(page2.items[19].id, 'run-6');

  const page3 = svc.getHistoryPage({ page: 3, pageSize: 20 });
  assert.strictEqual(page3.total, 45);
  assert.strictEqual(page3.items.length, 5);
  assert.strictEqual(page3.items[0].id, 'run-5');
  assert.strictEqual(page3.items[4].id, 'run-1');

  const page4 = svc.getHistoryPage({ page: 4, pageSize: 20 });
  assert.strictEqual(page4.items.length, 0);
  assert.strictEqual(page4.total, 45);

  const weekly = svc.getHistoryPage({ page: 1, pageSize: 2, type: 'weekly' });
  assert.strictEqual(weekly.total, 6);
  assert.strictEqual(weekly.items.length, 2);
  assert.strictEqual(weekly.items[0].id, 'run-42');
  assert.strictEqual(weekly.items[1].id, 'run-35');

  const partial = svc.getHistoryPage({ page: 1, pageSize: 50, status: 'partial' });
  assert.strictEqual(partial.total, 9);
  assert.ok(
    partial.items.every((row: any) => row.local_status === 'success' && row.nas_status === 'failed'),
  );

  const searched = svc.getHistoryPage({ page: 1, pageSize: 20, q: 'hash-44' });
  assert.strictEqual(searched.total, 1);
  assert.strictEqual(searched.items[0].id, 'run-44');

  const dateSearched = svc.getHistoryPage({ page: 1, pageSize: 20, q: '28 Dec 2026' });
  assert.strictEqual(dateSearched.total, 45);

  const legacy = ctl.getHistory();
  assert.ok(Array.isArray(legacy));
  assert.strictEqual(legacy.length, 20);
  assert.strictEqual(legacy[0].id, 'run-45');

  const ctlPage = ctl.getHistory('2', '20');
  assert.strictEqual(ctlPage.total, 45);
  assert.strictEqual(ctlPage.items[0].id, 'run-25');

  const ctlCapped = ctl.getHistory('1', '9999', 'weekly', 'all', '');
  assert.strictEqual(ctlCapped.pageSize, 100);
  assert.strictEqual(ctlCapped.total, 6);

  const ctlLegacy = ctl.getHistory();
  assert.ok(Array.isArray(ctlLegacy));
});

// ---------------------------------------------------------------- reset

test('POST /reset restores defaults, clears NAS credentials, keeps presets and audits safely', async () => {
  const { workDir, audits, ctl } = setup();
  seedConfig(workDir, {
    backup: { keep_local: false, verify_after_upload: false },
    schedule: {
      daily: { enabled: false, time: '04:00', type: 'database' },
      weekly: { enabled: false, day: 'Friday', time: '05:00', type: 'database+code' },
    },
    retention: { local_days: 10, nas_days: 20 },
  });
  const reset = await ctl.reset(REQ);
  assert.strictEqual(reset.ok, true);
  assert.strictEqual(reset.nas.enabled, true);
  assert.strictEqual(reset.nas.share_path, '');
  assert.strictEqual(reset.nas.username, '');
  assert.strictEqual(reset.nas.hasPassword, false);
  assert.strictEqual(reset.nas.configured, false);
  assert.strictEqual(reset.backup.keep_local, true);
  assert.strictEqual(reset.backup.verify_after_upload, true);
  assert.strictEqual(reset.retention.local_days, 60);
  assert.strictEqual(reset.retention.nas_days, 180);
  assert.deepStrictEqual(reset.schedule, {
    daily: { enabled: true, time: '02:00', type: 'database' },
    weekly: { enabled: true, day: 'Sunday', time: '03:00', type: 'database+code' },
    retention: { local_days: 60, nas_days: 180 },
  });
  assert.deepStrictEqual(reset.nas.presets, [{ label: 'Primary NAS', path: '//192.168.100.250/backup' }]);
  assert.ok(!JSON.stringify(reset).includes('secret-nas-pass'));
  const onDisk = JSON.parse(fs.readFileSync(path.join(workDir, 'config.json'), 'utf8'));
  assert.strictEqual(onDisk.nas.password, '');
  assert.strictEqual(onDisk.nas.username, '');
  assert.deepStrictEqual(onDisk.nas.presets, [{ label: 'Primary NAS', path: '//192.168.100.250/backup' }]);
  assert.strictEqual(audits.length, 1);
  assert.strictEqual(audits[0].action, 'BACKUP_CONFIG_RESET');
  assert.strictEqual(audits[0].module, 'BACKUP');
  assert.ok(!JSON.stringify(audits[0]).includes('secret-nas-pass'));
  assert.strictEqual(audits[0].oldValue.nas.hasPassword, true);
  assert.strictEqual(audits[0].newValue.nas.hasPassword, false);
});

// ---------------------------------------------------------------- queue: test-connection + run

test('POST /test-connection enqueues a nonce and returns the scheduler result without password', async () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  process.env.BACKUP_QUEUE_TIMEOUT_MS = '1500';
  process.env.BACKUP_QUEUE_POLL_MS = '10';
  const seen: any[] = [];
  const stop = startResponder(path.join(workDir, 'queue'), (req) => {
    seen.push(req);
    return {
      id: req.id,
      action: 'test-connection',
      ok: true,
      connected: true,
      writable: true,
      message: 'Connection successful. Share is reachable and writable.',
      share_path: '//192.168.100.250/backup',
      checked_at: '2026-12-28T01:00:00+06:30',
    };
  });
  try {
    const res = await ctl.testConnection();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.connected, true);
    assert.strictEqual(res.writable, true);
    assert.strictEqual(res.share_path, '//192.168.100.250/backup');
    assert.ok(res.message.includes('successful'));
    assert.ok(!JSON.stringify(res).includes('secret-nas-pass'));
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].action, 'test-connection');
    assert.ok(typeof seen[0].id === 'string' && seen[0].id.length >= 16);
    assert.ok(!JSON.stringify(seen[0]).includes('secret-nas-pass'));

    // Queue is clean: request and result files were consumed.
    const left = fs.readdirSync(path.join(workDir, 'queue')).filter((f: string) => f.endsWith('.json'));
    assert.deepStrictEqual(left, []);
  } finally {
    stop();
  }
});

test('POST /test-connection failure result redacts password and returns ok:false', async () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  process.env.BACKUP_QUEUE_TIMEOUT_MS = '1500';
  process.env.BACKUP_QUEUE_POLL_MS = '10';
  const stop = startResponder(path.join(workDir, 'queue'), (req) => ({
    id: req.id,
    action: 'test-connection',
    ok: false,
    connected: false,
    writable: false,
    message: 'Connection failed: mount.cifs secret-nas-pass denied',
    share_path: '//192.168.100.250/backup',
    checked_at: '2026-12-28T01:00:00+06:30',
  }));
  try {
    const res = await ctl.testConnection();
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.connected, false);
    assert.strictEqual(res.writable, false);
    assert.ok(res.message.includes('[REDACTED]'));
    assert.ok(!JSON.stringify(res).includes('secret-nas-pass'));
  } finally {
    stop();
  }
});

test('POST /test-connection timeout returns 504 {error, request_id, queued} and leaves request queued', async () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  process.env.BACKUP_QUEUE_TIMEOUT_MS = '80';
  process.env.BACKUP_QUEUE_POLL_MS = '10';
  const body = await expectHttpError(() => ctl.testConnection(), 504, 'queued');
  assert.strictEqual(body.queued, true);
  assert.ok(typeof body.request_id === 'string' && body.request_id.length > 0);
  const reqs = fs.readdirSync(path.join(workDir, 'queue')).filter((f: string) => f.endsWith('.req.json'));
  assert.strictEqual(reqs.length, 1);
  assert.strictEqual(reqs[0], `${body.request_id}.req.json`);
  const req = JSON.parse(fs.readFileSync(path.join(workDir, 'queue', reqs[0]), 'utf8'));
  assert.strictEqual(req.action, 'test-connection');
  assert.strictEqual(req.id, body.request_id);
  assert.ok(!JSON.stringify(req).includes('secret-nas-pass'));
});

test('enqueue removes stale leftover result files but keeps fresh ones', async () => {
  const { workDir, ctl } = setup();
  seedConfig(workDir);
  const queueDir = path.join(workDir, 'queue');
  fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
  const stale = path.join(queueDir, 'stale.res.json');
  const fresh = path.join(queueDir, 'fresh.res.json');
  fs.writeFileSync(stale, '{"ok":true}');
  fs.writeFileSync(fresh, '{"ok":true}');
  // writeFileSync stamps the real kernel clock, but pruneStaleQueueResults()
  // reads Node's Date.now() (moved by the night-clock gate). Stamp both files
  // with the same Node clock so "fresh" stays fresh at every simulated hour.
  const freshAt = new Date(Date.now());
  const old = new Date(freshAt.getTime() - 2 * 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  fs.utimesSync(fresh, freshAt, freshAt);
  await ctl.runBackup({}, REQ);
  assert.strictEqual(fs.existsSync(stale), false, 'stale result file must be pruned');
  assert.strictEqual(fs.existsSync(fresh), true, 'fresh result file must be kept');
});

test('POST /run enqueues manual backup, defaults to database, audits BACKUP_MANUAL_RUN and returns 202', async () => {
  const { workDir, audits, ctl } = setup();
  seedConfig(workDir);
  const res = await ctl.runBackup({}, REQ);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.action, 'backup-now');
  assert.strictEqual(res.content, 'database');
  assert.strictEqual(res.queued, true);
  assert.ok(typeof res.request_id === 'string');
  const reqPath = path.join(workDir, 'queue', `${res.request_id}.req.json`);
  assert.ok(fs.existsSync(reqPath));
  const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
  assert.strictEqual(req.action, 'backup-now');
  assert.strictEqual(req.content, 'database');
  assert.strictEqual(req.id, res.request_id);
  assert.ok(!JSON.stringify(req).includes('secret-nas-pass'));
  assert.strictEqual(audits.length, 1);
  assert.strictEqual(audits[0].action, 'BACKUP_MANUAL_RUN');
  assert.strictEqual(audits[0].recordId, res.request_id);
  assert.strictEqual(audits[0].newValue.content, 'database');
  assert.ok(!JSON.stringify(audits[0]).includes('secret-nas-pass'));

  const full = await ctl.runBackup({ content: 'database+code' }, REQ);
  assert.strictEqual(full.content, 'database+code');
  const fullReq = JSON.parse(fs.readFileSync(path.join(workDir, 'queue', `${full.request_id}.req.json`), 'utf8'));
  assert.strictEqual(fullReq.content, 'database+code');
  assert.strictEqual(audits[1].newValue.content, 'database+code');

  await expectHttpError(() => ctl.runBackup({ content: 'code' } as any, REQ), 400, 'database');
  assert.strictEqual(Reflect.getMetadata(HTTP_CODE_METADATA, BackupController.prototype.runBackup), 202);
  assert.strictEqual(Reflect.getMetadata(HTTP_CODE_METADATA, BackupController.prototype.testConnection), 200);
  assert.strictEqual(Reflect.getMetadata(HTTP_CODE_METADATA, BackupController.prototype.reset), 200);
});

// ---------------------------------------------------------------- auth + wiring

test('role guards enforce SYSTEM_ADMIN for writes; reads stay authenticated-only and never public', () => {
  const writeHandlers = ['updateConfig', 'updateSchedule', 'testConnection', 'runBackup', 'reset'];
  const readHandlers = ['getConfig', 'getStatus', 'getSchedule', 'getHistory'];
  for (const handler of writeHandlers) {
    assert.deepStrictEqual(
      Reflect.getMetadata(ROLES_KEY, BackupController.prototype[handler]),
      [RoleName.SYSTEM_ADMIN],
      `${handler} must require SYSTEM_ADMIN`,
    );
  }
  for (const handler of readHandlers) {
    assert.strictEqual(Reflect.getMetadata(ROLES_KEY, BackupController.prototype[handler]), undefined, `${handler} must be readable by any signed-in user`);
    assert.strictEqual(Reflect.getMetadata(IS_PUBLIC_KEY, BackupController.prototype[handler]), undefined);
  }
  assert.strictEqual(Reflect.getMetadata(IS_PUBLIC_KEY, BackupController), undefined);

  const reflector = {
    getAllAndOverride: (key: string, targets: any[]) => {
      for (const target of targets) {
        const value = Reflect.getMetadata(key, target);
        if (value !== undefined) return value;
      }
      return undefined;
    },
  };
  const guard = new RolesGuard(reflector as any);
  const ctx = (handler: string, user: any) =>
    ({
      getHandler: () => BackupController.prototype[handler],
      getClass: () => BackupController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as any;
  for (const handler of writeHandlers) {
    assert.strictEqual(guard.canActivate(ctx(handler, undefined)), false, `${handler} anonymous must be refused`);
    assert.strictEqual(
      guard.canActivate(ctx(handler, { id: 'u-1', roles: [{ name: RoleName.ADMINISTRATION }] })),
      false,
      `${handler} normal user must be refused`,
    );
    assert.strictEqual(
      guard.canActivate(ctx(handler, { id: 'u-admin', roles: [{ name: RoleName.SYSTEM_ADMIN }] })),
      true,
      `${handler} SYSTEM_ADMIN must be allowed`,
    );
  }
  for (const handler of readHandlers) {
    assert.strictEqual(guard.canActivate(ctx(handler, { id: 'u-1', roles: [{ name: RoleName.EMPLOYEE }] })), true);
  }
  // Global JwtAuthGuard rejects anonymous requests with 401 before RolesGuard.
  const providers = Reflect.getMetadata('providers', AppModule) ?? [];
  assert.ok(
    providers.some((p: any) => p?.provide === APP_GUARD && p?.useClass === JwtAuthGuard),
    'AppModule must register the global JwtAuthGuard (401 for anonymous callers)',
  );
  const guards = Reflect.getMetadata('__guards__', BackupController) ?? [];
  assert.ok(guards.includes(JwtAuthGuard), 'BackupController must be protected by JwtAuthGuard');
});

test('BackupModule is registered in AppModule and does not touch unrelated modules', () => {
  const imports = Reflect.getMetadata('imports', AppModule) ?? [];
  assert.ok(imports.includes(BackupModule), 'BackupModule must be in AppModule imports');
  const controllers = Reflect.getMetadata('controllers', BackupModule) ?? [];
  assert.deepStrictEqual(controllers, [BackupController]);
});

// ---------------------------------------------------------------- runner

(async () => {
  try {
    for (const [name, fn] of queue) {
      try {
        await fn();
        passed++;
        console.log(`  \u2713 ${name}`);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        failures.push(`${name}: ${msg}`);
        console.error(`  \u2717 ${name}\n    ${msg}`);
      }
    }
  } finally {
    for (const root of tempRoots) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* temp cleanup only */
      }
    }
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
