/**
 * Plan §24.7 item 3 — retention policy for Administration Telegram messages.
 *
 * Three buckets, never mixed:
 *  - INFO: status/informational mirrors (Delay reported, Ready to assign,
 *    Driver noted / Car ready / Returned, ...) — auto-delete after 2h by default.
 *  - DIGEST: day-end / shift-handover / weekly / ferry daily summaries —
 *    auto-delete after 2–4h (default 3h).
 *  - ACTION: action-required alerts — kept indefinitely by default; an optional
 *    cap can be enabled in Settings (0 = never auto-delete).
 *
 * Unknown notification types default to ACTION (kept), so adding a new alert
 * type can never make it disappear by accident.
 *
 * Only Telegram messages are tracked/deleted. In-app notifications, audit logs
 * and request/trip history are never touched by this policy.
 */

export type RetentionCategory = 'INFO' | 'ACTION' | 'DIGEST';

export interface MessageRetentionConfig {
  /** minutes before an INFO mirror is deleted (15–1440, default 120 = 2h) */
  infoTtlMinutes: number;
  /** minutes before an ADMIN digest is deleted (120–240, default 180 = 3h) */
  digestTtlMinutes: number;
  /** optional cap for ACTION alerts (0 = keep, 60–1440 minutes) */
  actionTtlMinutes: number;
}

export const MESSAGE_RETENTION_KEY = 'telegram.message_retention';

export const INFO_TTL_MIN_MINUTES = 15;
export const INFO_TTL_MAX_MINUTES = 1440;
export const INFO_TTL_DEFAULT_MINUTES = 120;

export const DIGEST_TTL_MIN_MINUTES = 120;
export const DIGEST_TTL_MAX_MINUTES = 240;
export const DIGEST_TTL_DEFAULT_MINUTES = 180;

export const ACTION_TTL_MIN_MINUTES = 60;
export const ACTION_TTL_MAX_MINUTES = 1440;
export const ACTION_TTL_DEFAULT_MINUTES = 0;

export const DEFAULT_MESSAGE_RETENTION: MessageRetentionConfig = {
  infoTtlMinutes: INFO_TTL_DEFAULT_MINUTES,
  digestTtlMinutes: DIGEST_TTL_DEFAULT_MINUTES,
  actionTtlMinutes: ACTION_TTL_DEFAULT_MINUTES,
};

/** Informational / status notification types (auto-delete after INFO TTL). */
export const INFO_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  // "Ready to assign" — approver → dispatcher hand-off (cars.service.notifyReadyToAssign)
  'APPROVED',
  // "Delay reported"
  'CAR_ETA_SET',
  // status notices: Driver noted / Car is ready / Returned
  'CAR_DRIVER_NOTED',
  'CAR_DRIVER_ARRIVED',
  'CAR_DRIVER_RETURNED',
  'CAR_ASSIGNED',
  'TRIP_COMPLETED',
  'CAR_ADMIN_EDITED',
  'CAR_TRIP_CHANGED',
  'CAR_ODO_SUPERSEDED',
  'CAR_REPLACEMENT_ASSIGNED',
  'CAR_REQUESTER_ARRIVED',
  'FERRY_STARTED',
  // document reminders are informational
  'VEHICLE_DOC_EXPIRY',
  'LICENSE_EXPIRY',
]);

/** Digest labels used by the direct raw sends (day-end, handover, weekly, ferry). */
export const DIGEST_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  'ADMIN_DIGEST',
  'DAY_END_DIGEST',
  'SHIFT_HANDOVER_DIGEST',
  'WEEKLY_USAGE_DIGEST',
  'FERRY_DAILY_DIGEST',
]);

/** Every action-required alert type we intentionally keep until resolved. */
export const ACTION_REQUIRED_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  'CAR_REQUESTER_OVERDUE',
  'ESCALATED',
  'WINDOW_ENDING',
  'START_PASSED',
  'ADMIN_UNASSIGNED',
  'CAR_NO_SHOW',
  'CAR_ISSUE_REPORTED',
  'CAR_WAITING_HANDOVER',
  'CAR_WAITING_REPLACEMENT',
  'CAR_REQUEST_INCOMPLETE',
  'REMINDER',
  'TELEGRAM_JOIN_REQUESTED',
  'TELEGRAM_MIRROR_FAILURE',
  'FERRY_START_STALLED',
]);

export function classifyNotificationType(type?: string | null): RetentionCategory {
  const t = String(type ?? '').trim();
  if (DIGEST_NOTIFICATION_TYPES.has(t)) return 'DIGEST';
  if (INFO_NOTIFICATION_TYPES.has(t)) return 'INFO';
  // Unknown types stay ACTION (never auto-deleted unless an action cap is set).
  return 'ACTION';
}

function readInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}

function pickValid(
  raw: Partial<MessageRetentionConfig>,
  key: keyof MessageRetentionConfig,
  fallback: number,
  min: number,
  max: number,
  allowZero = false,
): number {
  const n = readInt(raw[key]);
  if (n === null) return fallback;
  if (allowZero && n === 0) return 0;
  return n >= min && n <= max ? n : fallback;
}

/** Stored setting (JSON string or object) → effective config with safe defaults. */
export function normalizeMessageRetention(raw: unknown): MessageRetentionConfig {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = raw.trim() ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...DEFAULT_MESSAGE_RETENTION };
  }
  const obj = parsed as Partial<MessageRetentionConfig>;
  return {
    infoTtlMinutes: pickValid(obj, 'infoTtlMinutes', INFO_TTL_DEFAULT_MINUTES, INFO_TTL_MIN_MINUTES, INFO_TTL_MAX_MINUTES),
    digestTtlMinutes: pickValid(obj, 'digestTtlMinutes', DIGEST_TTL_DEFAULT_MINUTES, DIGEST_TTL_MIN_MINUTES, DIGEST_TTL_MAX_MINUTES),
    actionTtlMinutes: pickValid(obj, 'actionTtlMinutes', ACTION_TTL_DEFAULT_MINUTES, ACTION_TTL_MIN_MINUTES, ACTION_TTL_MAX_MINUTES, true),
  };
}

/** Validate a candidate config for the Settings save path; returns an error text or null. */
export function validateMessageRetention(cfg: MessageRetentionConfig): string | null {
  const info = readInt(cfg.infoTtlMinutes);
  if (info === null || info < INFO_TTL_MIN_MINUTES || info > INFO_TTL_MAX_MINUTES) {
    return `Admin Telegram info auto-delete minutes must be a whole number between ${INFO_TTL_MIN_MINUTES} and ${INFO_TTL_MAX_MINUTES}`;
  }
  const digest = readInt(cfg.digestTtlMinutes);
  if (digest === null || digest < DIGEST_TTL_MIN_MINUTES || digest > DIGEST_TTL_MAX_MINUTES) {
    return `Admin Telegram digest auto-delete minutes must be a whole number between ${DIGEST_TTL_MIN_MINUTES} and ${DIGEST_TTL_MAX_MINUTES}`;
  }
  const action = readInt(cfg.actionTtlMinutes);
  if (action === null || !(action === 0 || (action >= ACTION_TTL_MIN_MINUTES && action <= ACTION_TTL_MAX_MINUTES))) {
    return `Admin Telegram action-alert auto-delete minutes must be 0 (keep) or a whole number between ${ACTION_TTL_MIN_MINUTES} and ${ACTION_TTL_MAX_MINUTES}`;
  }
  return null;
}

/** Minutes for a bucket; 0 means "never auto-delete". */
export function retentionTtlMinutes(category: RetentionCategory, cfg: MessageRetentionConfig): number {
  if (category === 'INFO') return cfg.infoTtlMinutes;
  if (category === 'DIGEST') return cfg.digestTtlMinutes;
  return cfg.actionTtlMinutes;
}

export function computeDeleteAfterAt(
  category: RetentionCategory,
  cfg: MessageRetentionConfig,
  now: Date = new Date(),
): Date | null {
  const mins = retentionTtlMinutes(category, cfg);
  return mins > 0 ? new Date(now.getTime() + mins * 60_000) : null;
}

/** Bot API refuses deleteMessage for messages older than 48 hours. */
export const TELEGRAM_DELETE_AGE_LIMIT_MS = 48 * 3600_000;
