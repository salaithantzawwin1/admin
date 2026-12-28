import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AuditService } from '../audit/audit.service';
import { YANGON_OFFSET_MS } from '../util/yangon-time';
import {
  BACKUP_TIME_RE,
  BACKUP_WEEKDAYS,
  RunBackupDto,
  UpdateBackupConfigDto,
  UpdateBackupScheduleDto,
} from './backup.dto';

const DEFAULT_WORK_DIR = '/opt/admin/backup';
const DEFAULT_MOUNT_POINT = '/mnt/nas-backup';
const DEFAULT_DOMAIN = 'WORKGROUP';
const DAY_MS = 24 * 60 * 60 * 1000;
const QUEUE_RESULT_TTL_MS = 60 * 60 * 1000;
const SHORT_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const REQUIRED_HISTORY_KEYS = [
  'id',
  'started_at',
  'type',
  'content',
  'local_status',
  'nas_status',
  'size_bytes',
  'deleted_old_files',
] as const;
const HISTORY_PAGE_DEFAULT_SIZE = 20;
const HISTORY_PAGE_MAX_SIZE = 100;
const HISTORY_TIME_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Yangon',
  dateStyle: 'medium',
  timeStyle: 'medium',
});

export interface BackupHistoryPageQuery {
  page: number;
  pageSize: number;
  type?: string;
  status?: string;
  q?: string;
}

export interface BackupHistoryPage {
  items: Record<string, any>[];
  total: number;
  page: number;
  pageSize: number;
}

function historyOverallStatus(row: Record<string, any>): 'success' | 'partial' | 'failed' {
  if (row.local_status !== 'success') return 'failed';
  if (row.nas_status === 'success' || row.nas_status === 'disabled' || row.nas_status === 'skipped') {
    return 'success';
  }
  return 'partial';
}

/** Same Yangon date+time text the UI shows, for history search. */
function historyTimestampText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : HISTORY_TIME_FORMAT.format(date);
}

export interface BackupActor {
  userId?: string;
  username?: string;
}

interface NasPreset {
  label: string;
  path: string;
}

class ConfigValidationError extends Error {}

/**
 * Config defaults mirror scripts/server/backup-job.py. The host job and this
 * API share the same config.json under BACKUP_WORK_DIR.
 */
export function defaultBackupConfig(): Record<string, any> {
  return {
    version: 1,
    nas: {
      enabled: true,
      share_path: '',
      mount_point: DEFAULT_MOUNT_POINT,
      domain: DEFAULT_DOMAIN,
      username: '',
      password: '',
      presets: [],
    },
    backup: {
      keep_local: true,
      verify_after_upload: true,
    },
    schedule: {
      daily: { enabled: true, time: '02:00', type: 'database' },
      weekly: { enabled: true, day: 'Sunday', time: '03:00', type: 'database+code' },
    },
    retention: {
      local_days: 60,
      nas_days: 180,
    },
  };
}

function deepMerge(base: any, override: any): any {
  const out = Array.isArray(base) ? [...base] : { ...base };
  if (!override || typeof override !== 'object' || Array.isArray(override)) return out;
  for (const key of Object.keys(override)) {
    const value = override[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Accept smb://host/share[/sub] or UNC and return //host/share[/sub]. */
export function normalizeSharePath(raw: unknown): string {
  let value = String(raw ?? '').trim().replace(/\\/g, '/');
  value = value.replace(/^smb:\/\//i, '//');
  if (!value.startsWith('//')) return '';
  let rest = value.slice(2).replace(/\/+/g, '/');
  rest = rest.replace(/^\/+|\/+$/g, '');
  if (!rest || /\s/.test(rest)) return '';
  const parts = rest.split('/');
  if (parts.length < 2) return '';
  if (parts.some((part) => !part || part === '.' || part === '..')) return '';
  const host = parts[0];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) return '';
  const nameRe = /^[^/\\:*?"<>|]+$/;
  for (const part of parts.slice(1)) {
    if (!nameRe.test(part)) return '';
  }
  return `//${parts.join('/')}`;
}

/** Parse BACKUP_NAS_PRESETS (JSON list or CSV) into normalized presets. */
export function parseNasPresets(raw: unknown): NasPreset[] {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  let items: unknown[];
  if (text.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ConfigValidationError('BACKUP_NAS_PRESETS is not valid JSON');
    }
    if (!Array.isArray(parsed)) {
      throw new ConfigValidationError('BACKUP_NAS_PRESETS must be a JSON list');
    }
    items = parsed;
  } else {
    items = text
      .split(/[,;\n]+/)
      .map((token) => token.trim())
      .filter(Boolean);
  }
  const presets: NasPreset[] = [];
  for (const item of items) {
    let rawPath = '';
    let label: string | null = null;
    if (typeof item === 'string') {
      rawPath = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      rawPath = String(obj.path ?? obj.share_path ?? '');
      label = obj.label ? String(obj.label) : obj.name ? String(obj.name) : null;
    } else {
      continue;
    }
    const unc = normalizeSharePath(rawPath);
    if (unc) presets.push({ label: label || unc, path: unc });
  }
  return presets;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isRetentionDays(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3650;
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function finiteBytes(value: unknown): number | null {
  const n = finiteNumber(value);
  return n !== null && n >= 0 ? n : null;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function yangonIso(pseudoMs: number): string {
  const d = new Date(pseudoMs);
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:00+06:30`
  );
}

@Injectable()
export class BackupService {
  private readonly logger = new Logger('Backup');
  private nowFn: () => Date = () => new Date();

  constructor(private readonly audit: AuditService) {}

  // ---------- paths + config file ----------

  private get workDir(): string {
    const raw = (process.env.BACKUP_WORK_DIR || DEFAULT_WORK_DIR).trim() || DEFAULT_WORK_DIR;
    return path.resolve(raw);
  }

  private get configPath(): string {
    return path.join(this.workDir, 'config.json');
  }

  private get statePath(): string {
    return path.join(this.workDir, 'state.json');
  }

  private get runsPath(): string {
    return path.join(this.workDir, 'runs.jsonl');
  }

  private get queueDir(): string {
    return path.join(this.workDir, 'queue');
  }

  private readConfigFile(): Record<string, any> {
    let text: string;
    try {
      text = fs.readFileSync(this.configPath, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') return {};
      throw err;
    }
    try {
      const parsed = JSON.parse(text);
      if (!isPlainObject(parsed)) throw new ConfigValidationError('config.json must contain an object');
      return parsed;
    } catch (err) {
      if (err instanceof ConfigValidationError) throw err;
      throw new ConfigValidationError('config.json is not valid JSON');
    }
  }

  private readState(): Record<string, any> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  private writeJsonAtomic(target: string, data: unknown, mode = 0o600): void {
    const dir = path.dirname(target);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${randomUUID()}.tmp`;
    let fd: number | null = null;
    try {
      fd = fs.openSync(tmp, 'w', mode);
      fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.chmodSync(tmp, mode);
      fs.renameSync(tmp, target);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* already renamed or never created */
      }
    }
  }

  private validateConfigShape(cfg: Record<string, any>): void {
    if (!isPlainObject(cfg)) throw new ConfigValidationError('config must be an object');
    if (!isPlainObject(cfg.nas)) throw new ConfigValidationError('config.nas must be an object');
    const nas = cfg.nas;
    if (typeof nas.enabled !== 'boolean') throw new ConfigValidationError('config.nas.enabled must be a boolean');
    for (const key of ['share_path', 'mount_point', 'domain', 'username', 'password']) {
      if (typeof nas[key] !== 'string') throw new ConfigValidationError(`config.nas.${key} must be a string`);
    }
    if (nas.share_path && !normalizeSharePath(nas.share_path)) {
      throw new ConfigValidationError('invalid NAS share path');
    }
    const mountPoint = nas.mount_point || DEFAULT_MOUNT_POINT;
    if (!mountPoint.startsWith('/') || mountPoint === '/' || mountPoint.split('/').includes('..')) {
      throw new ConfigValidationError('invalid NAS mount point');
    }
    if (nas.presets !== undefined && !Array.isArray(nas.presets)) {
      throw new ConfigValidationError('config.nas.presets must be a list');
    }

    if (!isPlainObject(cfg.backup)) throw new ConfigValidationError('config.backup must be an object');
    for (const key of ['keep_local', 'verify_after_upload']) {
      if (typeof cfg.backup[key] !== 'boolean') {
        throw new ConfigValidationError(`config.backup.${key} must be a boolean`);
      }
    }

    if (!isPlainObject(cfg.schedule)) throw new ConfigValidationError('config.schedule must be an object');
    const daily = cfg.schedule.daily;
    const weekly = cfg.schedule.weekly;
    if (!isPlainObject(daily) || !isPlainObject(weekly)) {
      throw new ConfigValidationError('config.schedule daily and weekly must be objects');
    }
    if (typeof daily.enabled !== 'boolean' || typeof weekly.enabled !== 'boolean') {
      throw new ConfigValidationError('schedule enabled flags must be booleans');
    }
    if (typeof daily.time !== 'string' || !BACKUP_TIME_RE.test(daily.time)) {
      throw new ConfigValidationError('invalid daily time; expected HH:MM');
    }
    if (typeof weekly.time !== 'string' || !BACKUP_TIME_RE.test(weekly.time)) {
      throw new ConfigValidationError('invalid weekly time; expected HH:MM');
    }
    if (daily.type !== 'database') throw new ConfigValidationError('daily backup type must be database');
    if (weekly.type !== 'database+code') {
      throw new ConfigValidationError('weekly backup type must be database+code');
    }
    if (!BACKUP_WEEKDAYS.includes(weekly.day)) {
      throw new ConfigValidationError('invalid weekly day');
    }

    if (!isPlainObject(cfg.retention)) throw new ConfigValidationError('config.retention must be an object');
    for (const key of ['local_days', 'nas_days']) {
      if (!isRetentionDays(cfg.retention[key])) {
        throw new ConfigValidationError(`invalid retention ${key}; expected 1-3650`);
      }
    }
  }

  private presetsFromConfig(cfg: Record<string, any>): NasPreset[] {
    try {
      return parseNasPresets(JSON.stringify(Array.isArray(cfg?.nas?.presets) ? cfg.nas.presets : []));
    } catch {
      return [];
    }
  }

  private loadConfig(): Record<string, any> {
    let cfg: Record<string, any>;
    try {
      const raw = this.readConfigFile();
      cfg = deepMerge(defaultBackupConfig(), raw);
      const envPresets = parseNasPresets(process.env.BACKUP_NAS_PRESETS ?? '');
      if (envPresets.length) cfg.nas.presets = envPresets;
      if (typeof cfg.nas.share_path === 'string' && cfg.nas.share_path.trim()) {
        const normalized = normalizeSharePath(cfg.nas.share_path);
        if (!normalized) throw new ConfigValidationError('invalid NAS share path');
        cfg.nas.share_path = normalized;
      }
      this.validateConfigShape(cfg);
      cfg.nas.presets = this.presetsFromConfig(cfg);
      return cfg;
    } catch (err) {
      if (err instanceof ConfigValidationError) {
        throw new HttpException({ error: err.message }, HttpStatus.INTERNAL_SERVER_ERROR);
      }
      throw err;
    }
  }

  private saveConfig(cfg: Record<string, any>): void {
    cfg.nas.presets = this.presetsFromConfig(cfg);
    this.validateConfigShape(cfg);
    this.writeJsonAtomic(this.configPath, cfg);
  }

  private assertNasReady(cfg: Record<string, any>): void {
    if (!cfg.nas.enabled) return;
    if (!normalizeSharePath(cfg.nas.share_path)) {
      throw new BadRequestException({ error: 'Share path is required when NAS backup is enabled' });
    }
    if (!String(cfg.nas.username || '').trim()) {
      throw new BadRequestException({ error: 'Username is required when NAS backup is enabled' });
    }
    if (!String(cfg.nas.password || '')) {
      throw new BadRequestException({ error: 'Password is required when NAS backup is enabled' });
    }
  }

  /** Connection settings that make a previous NAS status stale when changed. */
  private nasConnectionSignature(cfg: Record<string, any>): string {
    const nas = cfg?.nas ?? {};
    return JSON.stringify([
      Boolean(nas.enabled),
      normalizeSharePath(nas.share_path),
      nas.mount_point ?? DEFAULT_MOUNT_POINT,
      nas.domain ?? DEFAULT_DOMAIN,
      nas.username ?? '',
      nas.password ?? '',
    ]);
  }

  private clearNasState(): void {
    try {
      const state = this.readState();
      this.writeJsonAtomic(this.statePath, {
        ...state,
        nas_connected: false,
        nas_writable: false,
        nas_error: null,
        nas_checked_at: null,
        nas_free_bytes: null,
        nas_total_bytes: null,
      });
    } catch (err) {
      this.logger.warn(
        `Could not clear NAS status after config change: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private sanitizeConfig(cfg: Record<string, any>): Record<string, any> {
    const nas = cfg?.nas ?? {};
    const backup = cfg?.backup ?? {};
    const schedule = cfg?.schedule ?? {};
    const retention = cfg?.retention ?? {};
    return {
      version: cfg?.version ?? 1,
      nas: {
        enabled: Boolean(nas.enabled),
        share_path: normalizeSharePath(nas.share_path) || '',
        mount_point: nas.mount_point || DEFAULT_MOUNT_POINT,
        domain: nas.domain ?? '',
        username: nas.username ?? '',
        hasPassword: Boolean(nas.password),
        presets: Array.isArray(nas.presets) ? nas.presets : [],
      },
      backup: {
        keep_local: Boolean(backup.keep_local),
        verify_after_upload: Boolean(backup.verify_after_upload),
      },
      schedule: {
        daily: { ...(schedule.daily ?? {}) },
        weekly: { ...(schedule.weekly ?? {}) },
      },
      retention: {
        local_days: retention.local_days,
        nas_days: retention.nas_days,
      },
    };
  }

  private redact(text: string, secrets: string[] = []): string {
    let out = String(text ?? '');
    for (const secret of secrets) {
      if (secret) out = out.split(secret).join('[REDACTED]');
    }
    return out;
  }

  private toHttpError(err: unknown): HttpException {
    if (err instanceof HttpException) return err;
    const raw = err instanceof Error ? err.message : String(err);
    const message = this.redact(raw, [this.currentPasswordSafe()]) || 'Backup operation failed';
    this.logger.error(`Backup API error: ${message}`);
    return new HttpException({ error: message }, HttpStatus.INTERNAL_SERVER_ERROR);
  }

  private currentPasswordSafe(): string {
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      return typeof raw?.nas?.password === 'string' ? raw.nas.password : '';
    } catch {
      return '';
    }
  }

  private async writeAudit(
    actor: BackupActor,
    action: string,
    oldValue?: unknown,
    newValue?: unknown,
    recordId?: string,
  ): Promise<void> {
    try {
      await this.audit.log({
        userId: actor?.userId,
        username: actor?.username,
        action,
        module: 'BACKUP',
        recordId,
        oldValue,
        newValue,
      });
    } catch (err) {
      this.logger.warn(`Could not write audit ${action}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---------- schedule previews (Asia/Yangon, server-side) ----------

  private nextRun(entry: Record<string, any>, weekly: boolean, now: Date) {
    const enabled = Boolean(entry?.enabled);
    const time = String(entry?.time ?? '');
    const match = BACKUP_TIME_RE.exec(time);
    if (!match) throw new ConfigValidationError(`invalid time ${time}`);
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!enabled) {
      return {
        enabled: false,
        time,
        day: weekly ? entry?.day ?? null : null,
        type: entry?.type ?? (weekly ? 'database+code' : 'database'),
        cron: 'disabled',
        next_run: null,
        next_run_label: 'disabled',
      };
    }
    const shifted = new Date(now.getTime() + YANGON_OFFSET_MS);
    const year = shifted.getUTCFullYear();
    const month = shifted.getUTCMonth();
    const date = shifted.getUTCDate();
    const currentWeekday = (shifted.getUTCDay() + 6) % 7; // Monday = 0
    const todayPseudo = Date.UTC(year, month, date);
    const nowPseudo = now.getTime() + YANGON_OFFSET_MS;
    let targetWeekday: number | null = null;
    let cron: string;
    if (weekly) {
      const day = entry?.day ?? 'Sunday';
      if (!BACKUP_WEEKDAYS.includes(day)) throw new ConfigValidationError('invalid weekly day');
      targetWeekday = BACKUP_WEEKDAYS.indexOf(day);
      cron = `${minute} ${hour} * * ${(targetWeekday + 1) % 7}`;
    } else {
      cron = `${minute} ${hour} * * *`;
    }
    let candidatePseudo = todayPseudo + (hour * 60 + minute) * 60 * 1000;
    if (targetWeekday === null) {
      if (candidatePseudo <= nowPseudo) candidatePseudo += DAY_MS;
    } else {
      let daysAhead = (targetWeekday - currentWeekday + 7) % 7;
      candidatePseudo += daysAhead * DAY_MS;
      if (daysAhead === 0 && candidatePseudo <= nowPseudo) {
        daysAhead = 7;
        candidatePseudo += 7 * DAY_MS;
      }
    }
    const candidateMidnight = candidatePseudo - (hour * 60 + minute) * 60 * 1000;
    const dayDiff = Math.round((candidateMidnight - todayPseudo) / DAY_MS);
    let label: string;
    if (dayDiff === 0) label = 'today';
    else if (dayDiff === 1) label = 'tomorrow';
    else {
      const candidateShifted = new Date(candidateMidnight);
      const candidateWeekday = (candidateShifted.getUTCDay() + 6) % 7;
      label = `${SHORT_DAYS[candidateWeekday]} in ${dayDiff}d`;
    }
    return {
      enabled: true,
      time,
      day: weekly ? entry?.day ?? null : null,
      type: entry?.type ?? (weekly ? 'database+code' : 'database'),
      cron,
      next_run: yangonIso(candidatePseudo),
      next_run_label: `${label} ${time}`,
    };
  }

  private buildPreviews(cfg: Record<string, any>, now: Date = this.nowFn()) {
    const schedule = cfg.schedule ?? {};
    return {
      daily: this.nextRun(schedule.daily ?? {}, false, now),
      weekly: this.nextRun(schedule.weekly ?? {}, true, now),
    };
  }

  private scheduleShape(cfg: Record<string, any>): Record<string, any> {
    const daily = cfg.schedule.daily;
    const weekly = cfg.schedule.weekly;
    const retention = cfg.retention;
    return {
      daily: {
        enabled: Boolean(daily.enabled),
        time: daily.time,
        type: 'database',
      },
      weekly: {
        enabled: Boolean(weekly.enabled),
        day: weekly.day,
        time: weekly.time,
        type: 'database+code',
      },
      retention: {
        local_days: retention.local_days,
        nas_days: retention.nas_days,
      },
    };
  }

  private localStatus() {
    const dir = this.workDir;
    let writable = false;
    let free_bytes: number | null = null;
    let total_bytes: number | null = null;
    try {
      const st = fs.statSync(dir);
      if (st.isDirectory()) {
        try {
          fs.accessSync(dir, fs.constants.W_OK);
          writable = true;
        } catch {
          writable = false;
        }
        const df = fs.statfsSync(dir);
        free_bytes = Number(df.bavail) * Number(df.bsize);
        total_bytes = Number(df.blocks) * Number(df.bsize);
      }
    } catch {
      /* missing or unreadable local dir: report path with null space */
    }
    return { path: dir, free_bytes, total_bytes, writable };
  }

  private configResponse(cfg: Record<string, any>): Record<string, any> {
    const nas = cfg.nas;
    const state = this.readState();
    const unc = normalizeSharePath(nas.share_path);
    const enabled = Boolean(nas.enabled);
    const configured = Boolean(unc);
    let connected = false;
    let writable = false;
    let error: string | null = null;
    let free_bytes: number | null = null;
    let total_bytes: number | null = null;
    const checked_at: string | null = typeof state.nas_checked_at === 'string' ? state.nas_checked_at : null;
    if (!enabled) {
      error = null;
    } else if (!configured) {
      error = 'NAS share path is not configured';
    } else {
      connected = Boolean(state.nas_connected);
      writable = Boolean(state.nas_writable) && connected;
      error = typeof state.nas_error === 'string' && state.nas_error.trim() ? state.nas_error : null;
      if (connected) {
        free_bytes = finiteBytes(state.nas_free_bytes);
        total_bytes = finiteBytes(state.nas_total_bytes);
      }
    }
    return {
      nas: {
        enabled,
        share_path: unc,
        mount_point: nas.mount_point || DEFAULT_MOUNT_POINT,
        domain: nas.domain || DEFAULT_DOMAIN,
        username: nas.username || '',
        hasPassword: Boolean(nas.password),
        presets: this.presetsFromConfig(cfg),
        configured,
        connected,
        writable,
        free_bytes,
        total_bytes,
        error,
        checked_at,
      },
      backup: {
        keep_local: Boolean(cfg.backup.keep_local),
        verify_after_upload: Boolean(cfg.backup.verify_after_upload),
      },
      schedule: this.scheduleShape(cfg),
      retention: {
        local_days: cfg.retention.local_days,
        nas_days: cfg.retention.nas_days,
      },
      local: this.localStatus(),
      previews: this.buildPreviews(cfg),
    };
  }

  // ---------- public API ----------

  getConfig(): Record<string, any> {
    try {
      return this.configResponse(this.loadConfig());
    } catch (err) {
      throw this.toHttpError(err);
    }
  }

  getSchedule(): Record<string, any> {
    try {
      return this.scheduleShape(this.loadConfig());
    } catch (err) {
      throw this.toHttpError(err);
    }
  }

  async updateSchedule(dto: UpdateBackupScheduleDto | undefined, actor: BackupActor): Promise<Record<string, any>> {
    try {
      const input: any = dto ?? {};
      if (!isPlainObject(input)) throw new BadRequestException({ error: 'schedule body must be an object' });
      const cfg = this.loadConfig();
      const oldValue = this.scheduleShape(cfg);
      if (input.daily !== undefined) {
        if (!isPlainObject(input.daily)) throw new BadRequestException({ error: 'daily must be an object' });
        const daily = input.daily;
        if (daily.enabled !== undefined) {
          if (typeof daily.enabled !== 'boolean') throw new BadRequestException({ error: 'daily.enabled must be a boolean' });
          cfg.schedule.daily.enabled = daily.enabled;
        }
        if (daily.time !== undefined) {
          if (typeof daily.time !== 'string' || !BACKUP_TIME_RE.test(daily.time)) {
            throw new BadRequestException({ error: 'Daily time must be HH:MM (00:00–23:59)' });
          }
          cfg.schedule.daily.time = daily.time;
        }
        if (daily.type !== undefined && daily.type !== 'database') {
          throw new BadRequestException({ error: 'Daily backup type must be database' });
        }
      }
      if (input.weekly !== undefined) {
        if (!isPlainObject(input.weekly)) throw new BadRequestException({ error: 'weekly must be an object' });
        const weekly = input.weekly;
        if (weekly.enabled !== undefined) {
          if (typeof weekly.enabled !== 'boolean') throw new BadRequestException({ error: 'weekly.enabled must be a boolean' });
          cfg.schedule.weekly.enabled = weekly.enabled;
        }
        if (weekly.day !== undefined) {
          if (!BACKUP_WEEKDAYS.includes(weekly.day)) {
            throw new BadRequestException({ error: 'Weekly day must be Monday–Sunday' });
          }
          cfg.schedule.weekly.day = weekly.day;
        }
        if (weekly.time !== undefined) {
          if (typeof weekly.time !== 'string' || !BACKUP_TIME_RE.test(weekly.time)) {
            throw new BadRequestException({ error: 'Weekly time must be HH:MM (00:00–23:59)' });
          }
          cfg.schedule.weekly.time = weekly.time;
        }
        if (weekly.type !== undefined && weekly.type !== 'database+code') {
          throw new BadRequestException({ error: 'Weekly backup type must be database+code' });
        }
      }
      if (input.retention !== undefined) {
        if (!isPlainObject(input.retention)) throw new BadRequestException({ error: 'retention must be an object' });
        for (const key of ['local_days', 'nas_days'] as const) {
          if (input.retention[key] !== undefined) {
            if (!isRetentionDays(input.retention[key])) {
              throw new BadRequestException({ error: `${key} must be an integer between 1 and 3650` });
            }
            cfg.retention[key] = input.retention[key];
          }
        }
      }
      cfg.schedule.daily.type = 'database';
      cfg.schedule.weekly.type = 'database+code';
      try {
        this.validateConfigShape(cfg);
      } catch (err) {
        if (err instanceof ConfigValidationError) throw new BadRequestException({ error: err.message });
        throw err;
      }
      this.saveConfig(cfg);
      const newValue = this.scheduleShape(cfg);
      await this.writeAudit(actor, 'BACKUP_SCHEDULE_UPDATED', oldValue, newValue);
      return newValue;
    } catch (err) {
      throw this.toHttpError(err);
    }
  }

  async updateConfig(dto: UpdateBackupConfigDto | undefined, actor: BackupActor): Promise<Record<string, any>> {
    try {
      const input: any = dto ?? {};
      if (!isPlainObject(input)) throw new BadRequestException({ error: 'config body must be an object' });
      const cfg = this.loadConfig();
      const oldSanitized = this.sanitizeConfig(cfg);
      const oldNasSignature = this.nasConnectionSignature(cfg);
      if (input.nas !== undefined) {
        if (!isPlainObject(input.nas)) throw new BadRequestException({ error: 'nas must be an object' });
        const nas = input.nas;
        if (nas.enabled !== undefined) {
          if (typeof nas.enabled !== 'boolean') throw new BadRequestException({ error: 'nas.enabled must be a boolean' });
          cfg.nas.enabled = nas.enabled;
        }
        if (nas.share_path !== undefined) {
          if (typeof nas.share_path !== 'string') throw new BadRequestException({ error: 'share_path must be a string' });
          const trimmed = nas.share_path.trim();
          if (trimmed) {
            const normalized = normalizeSharePath(trimmed);
            if (!normalized) {
              throw new BadRequestException({
                error: 'Enter a valid SMB/CIFS path, e.g. //NAS-HOST/share/subfolder or smb://NAS-HOST/share/subfolder',
              });
            }
            cfg.nas.share_path = normalized;
          } else {
            cfg.nas.share_path = '';
          }
        }
        if (nas.mount_point !== undefined) {
          if (typeof nas.mount_point !== 'string') throw new BadRequestException({ error: 'mount_point must be a string' });
          const mountPoint = nas.mount_point.trim();
          if (!mountPoint.startsWith('/') || mountPoint === '/' || mountPoint.split('/').includes('..')) {
            throw new BadRequestException({ error: 'mount_point must be an absolute path other than /' });
          }
          cfg.nas.mount_point = mountPoint;
        }
        if (nas.domain !== undefined) {
          if (typeof nas.domain !== 'string') throw new BadRequestException({ error: 'domain must be a string' });
          cfg.nas.domain = nas.domain.trim();
        }
        if (nas.username !== undefined) {
          if (typeof nas.username !== 'string') throw new BadRequestException({ error: 'username must be a string' });
          cfg.nas.username = nas.username.trim();
        }
        if (nas.password !== undefined && nas.password !== null) {
          if (typeof nas.password !== 'string') throw new BadRequestException({ error: 'password must be a string' });
          // Omitted or empty password keeps the existing credential.
          if (nas.password.length > 0) cfg.nas.password = nas.password;
        }
      }
      if (input.backup !== undefined) {
        if (!isPlainObject(input.backup)) throw new BadRequestException({ error: 'backup must be an object' });
        for (const key of ['keep_local', 'verify_after_upload'] as const) {
          if (input.backup[key] !== undefined) {
            if (typeof input.backup[key] !== 'boolean') {
              throw new BadRequestException({ error: `backup.${key} must be a boolean` });
            }
            cfg.backup[key] = input.backup[key];
          }
        }
      }
      if (input.retention !== undefined) {
        if (!isPlainObject(input.retention)) throw new BadRequestException({ error: 'retention must be an object' });
        for (const key of ['local_days', 'nas_days'] as const) {
          if (input.retention[key] !== undefined) {
            if (!isRetentionDays(input.retention[key])) {
              throw new BadRequestException({ error: `${key} must be an integer between 1 and 3650` });
            }
            cfg.retention[key] = input.retention[key];
          }
        }
      }
      try {
        this.validateConfigShape(cfg);
      } catch (err) {
        if (err instanceof ConfigValidationError) throw new BadRequestException({ error: err.message });
        throw err;
      }
      this.assertNasReady(cfg);
      this.saveConfig(cfg);
      if (this.nasConnectionSignature(cfg) !== oldNasSignature) this.clearNasState();
      const newSanitized = this.sanitizeConfig(cfg);
      await this.writeAudit(actor, 'BACKUP_CONFIG_UPDATED', oldSanitized, newSanitized);
      return this.configResponse(this.loadConfig());
    } catch (err) {
      throw this.toHttpError(err);
    }
  }

  async resetConfig(actor: BackupActor): Promise<Record<string, any>> {
    try {
      const existing = this.loadConfig();
      const oldSanitized = this.sanitizeConfig(existing);
      const cfg = defaultBackupConfig();
      const envPresets = parseNasPresets(process.env.BACKUP_NAS_PRESETS ?? '');
      cfg.nas.presets = envPresets.length ? envPresets : this.presetsFromConfig(existing);
      this.saveConfig(cfg);
      this.clearNasState();
      const newSanitized = this.sanitizeConfig(cfg);
      await this.writeAudit(actor, 'BACKUP_CONFIG_RESET', oldSanitized, newSanitized);
      return { ok: true, ...this.configResponse(this.loadConfig()) };
    } catch (err) {
      throw this.toHttpError(err);
    }
  }

  private readHistoryRows(): Record<string, any>[] {
    try {
      let text: string;
      try {
        text = fs.readFileSync(this.runsPath, 'utf8');
      } catch (err: any) {
        if (err?.code === 'ENOENT') return [];
        throw err;
      }
      const password = this.currentPasswordSafe();
      const rows: Record<string, any>[] = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let raw: any;
        try {
          raw = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!isPlainObject(raw)) continue;
        const localDeleted = finiteNumber(raw.deleted_old_local);
        const nasDeleted = finiteNumber(raw.deleted_old_nas);
        const totalRaw = finiteNumber(raw.deleted_old_files);
        const item: Record<string, any> = {
          id: raw.id ?? null,
          started_at: raw.started_at ?? null,
          type: raw.type ?? null,
          content: raw.content ?? null,
          local_status: raw.local_status ?? 'failed',
          nas_status: raw.nas_status ?? 'failed',
          size_bytes: finiteNumber(raw.size_bytes) ?? 0,
          deleted_old_files: totalRaw ?? (localDeleted ?? 0) + (nasDeleted ?? 0),
        };
        if (localDeleted !== null) item.deleted_old_local = localDeleted;
        if (nasDeleted !== null) item.deleted_old_nas = nasDeleted;
        if (raw.error !== undefined && raw.error !== null && String(raw.error).trim()) {
          item.error = this.redact(String(raw.error), [password]);
        }
        if (typeof raw.filename === 'string' && raw.filename.trim()) {
          item.filename = this.redact(raw.filename.trim(), [password]);
        }
        if (typeof raw.finished_at === 'string' && raw.finished_at.trim()) {
          item.finished_at = raw.finished_at.trim();
        }
        if (typeof raw.archive_sha256 === 'string' && raw.archive_sha256.trim()) {
          item.archive_sha256 = raw.archive_sha256.trim();
        }
        rows.push(item);
      }
      rows.reverse();
      // Keep the exact required key order first, then optional keys.
      return rows.map((item) => {
        const out: Record<string, any> = {};
        for (const key of REQUIRED_HISTORY_KEYS) out[key] = item[key];
        for (const key of ['deleted_old_local', 'deleted_old_nas', 'error', 'filename', 'finished_at', 'archive_sha256']) {
          if (item[key] !== undefined) out[key] = item[key];
        }
        return out;
      });
    } catch (err) {
      throw this.toHttpError(err);
    }
  }

  /** Legacy response: newest 20 runs as a plain array. */
  getHistory(): Record<string, any>[] {
    return this.readHistoryRows().slice(0, HISTORY_PAGE_DEFAULT_SIZE);
  }

  /** One page of history, newest first; filters run before pagination. */
  getHistoryPage(query: BackupHistoryPageQuery): BackupHistoryPage {
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const pageSize = Math.min(
      HISTORY_PAGE_MAX_SIZE,
      Math.max(1, Math.floor(Number(query.pageSize) || HISTORY_PAGE_DEFAULT_SIZE)),
    );
    const type = query.type && query.type !== 'all' ? query.type : undefined;
    const status = query.status && query.status !== 'all' ? query.status : undefined;
    let rows = this.readHistoryRows();
    if (type) rows = rows.filter((row) => row.type === type);
    if (status) rows = rows.filter((row) => historyOverallStatus(row) === status);
    const q = query.q?.trim().toLowerCase();
    if (q) {
      rows = rows.filter((row) =>
        [
          row.id,
          row.filename,
          row.archive_sha256,
          row.type,
          row.content,
          row.local_status,
          row.nas_status,
          historyOverallStatus(row),
          row.error,
          historyTimestampText(row.started_at),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q),
      );
    }
    const total = rows.length;
    const start = (page - 1) * pageSize;
    return { items: rows.slice(start, start + pageSize), total, page, pageSize };
  }

  // ---------- queue (shared with scripts/server/backup-job.py) ----------

  private ensureQueueDir(): void {
    if (!fs.existsSync(this.queueDir)) {
      fs.mkdirSync(this.queueDir, { recursive: true, mode: 0o700 });
    }
  }

  /** Result files left behind after a 504 timeout are removed once they age out. */
  private pruneStaleQueueResults(): void {
    const cutoff = Date.now() - QUEUE_RESULT_TTL_MS;
    try {
      for (const name of fs.readdirSync(this.queueDir)) {
        if (!name.endsWith('.res.json')) continue;
        const file = path.join(this.queueDir, name);
        try {
          if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
        } catch {
          /* the job or another reader may already have removed it */
        }
      }
    } catch {
      /* queue dir missing or unreadable: nothing to prune */
    }
  }

  private enqueueRequest(action: string, payload: Record<string, unknown> = {}): string {
    this.ensureQueueDir();
    this.pruneStaleQueueResults();
    const id = randomUUID();
    const request = {
      id,
      action,
      requested_at: this.nowFn().toISOString(),
      ...payload,
    };
    this.writeJsonAtomic(path.join(this.queueDir, `${id}.req.json`), request);
    return id;
  }

  private queueTimeoutMs(): number {
    const raw = Number(process.env.BACKUP_QUEUE_TIMEOUT_MS);
    return Number.isFinite(raw) && raw >= 50 ? raw : 18000;
  }

  private queuePollMs(): number {
    const raw = Number(process.env.BACKUP_QUEUE_POLL_MS);
    return Number.isFinite(raw) && raw >= 5 ? raw : 150;
  }

  private async waitForQueueResult(id: string, timeoutMs: number): Promise<Record<string, any>> {
    const resultPath = path.join(this.queueDir, `${id}.res.json`);
    const deadline = Date.now() + timeoutMs;
    const pollMs = this.queuePollMs();
    for (;;) {
      if (fs.existsSync(resultPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
          if (isPlainObject(parsed)) {
            try {
              fs.unlinkSync(resultPath);
            } catch {
              /* the job or another reader may already have removed it */
            }
            return parsed;
          }
        } catch {
          /* atomic writer in flight or bad result: retry until deadline */
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
    }
    throw new HttpException(
      {
        error: 'Backup scheduler did not respond in time; request is queued',
        request_id: id,
        queued: true,
      },
      HttpStatus.GATEWAY_TIMEOUT,
    );
  }

  async testConnection(): Promise<Record<string, any>> {
    try {
      const id = this.enqueueRequest('test-connection');
      const result = await this.waitForQueueResult(id, this.queueTimeoutMs());
      const secret = this.currentPasswordSafe();
      const ok = Boolean(result.ok);
      const message = this.redact(
        String(result.message ?? result.error ?? (ok ? 'Connection successful.' : 'Connection failed')),
        [secret],
      );
      const sharePath = typeof result.share_path === 'string' ? result.share_path : '';
      return {
        ok,
        message,
        connected: Boolean(result.connected ?? ok),
        writable: Boolean(result.writable ?? ok),
        share_path: normalizeSharePath(sharePath) || sharePath,
        checked_at: result.checked_at ?? null,
      };
    } catch (err) {
      throw this.toHttpError(err);
    }
  }

  async runBackup(dto: RunBackupDto | undefined, actor: BackupActor): Promise<Record<string, any>> {
    try {
      const content = dto?.content ?? 'database';
      if (content !== 'database' && content !== 'database+code') {
        throw new BadRequestException({ error: 'content must be database or database+code' });
      }
      const id = this.enqueueRequest('backup-now', {
        content,
        requested_by: actor?.username ?? null,
      });
      await this.writeAudit(actor, 'BACKUP_MANUAL_RUN', undefined, { content, request_id: id }, id);
      return { ok: true, request_id: id, action: 'backup-now', content, queued: true };
    } catch (err) {
      throw this.toHttpError(err);
    }
  }
}
