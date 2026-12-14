import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { Actor } from '../org/org.service';

/**
 * P3-4 (Req 17 / ND-5) — email channel configuration.
 *
 * Email is a secondary channel only: the in-app Notification row is the
 * system of record, and this channel is OFF until an administrator saves
 * a working SMTP config here. The password is a credential — the API
 * returns only a mask (same pattern as the Telegram bot token), and a
 * masked value sent back by the form means "unchanged".
 *
 * Per-type switches let an admin send email only for the notification
 * types that matter (e.g. approvals) — a type absent from the list, or a
 * list left empty, means "all types when email is enabled". That keeps
 * the no-config default behaviour identical to today: no email at all.
 */
export interface EmailConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  /** masked for display — the real password never leaves the server */
  password: string;
  /** is a password stored at all (the UI cannot tell from the mask) */
  passwordSet: boolean;
  from: string;
  /** NotificationType values allowed to send email; empty = all types */
  types: string[];
  /** P3-4 coverage: intermediate approvals also notify the requester */
  notifyRequesterOnIntermediate: boolean;
}

export const EMAIL_CONFIG_KEY = 'notifications.email';

export const DEFAULT_EMAIL_CONFIG: EmailConfig = {
  enabled: false,
  host: '',
  port: 587,
  secure: false,
  user: '',
  password: '',
  passwordSet: false,
  from: '',
  types: [],
  notifyRequesterOnIntermediate: false,
};

const MASK_CHAR = '•';

function maskSecret(value: string): string {
  if (!value) return '';
  return `${MASK_CHAR.repeat(8)}${value.slice(-4)}`;
}

const looksMasked = (value: string) => value.includes(MASK_CHAR);

/** One parser for every reader so a stored value can never mean two things. */
export function parseEmailConfig(value: string | null | undefined): EmailConfig {
  if (!value) return { ...DEFAULT_EMAIL_CONFIG };
  try {
    const stored = JSON.parse(value) as Partial<EmailConfig>;
    const port = Number(stored.port);
    return {
      // explicit true only — anything else keeps email off
      enabled: stored.enabled === true,
      host: typeof stored.host === 'string' ? stored.host : '',
      port: Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.round(port) : 587,
      secure: stored.secure === true,
      user: typeof stored.user === 'string' ? stored.user : '',
      password: typeof stored.password === 'string' ? stored.password : '',
      passwordSet: typeof stored.password === 'string' && stored.password !== '',
      from: typeof stored.from === 'string' ? stored.from : '',
      types: Array.isArray(stored.types) ? stored.types.filter((t) => typeof t === 'string') : [],
      notifyRequesterOnIntermediate: stored.notifyRequesterOnIntermediate === true,
    };
  } catch {
    return { ...DEFAULT_EMAIL_CONFIG };
  }
}

/** May this notification type use the email channel under this config? */
export function emailAllowedForType(config: EmailConfig, type: string): boolean {
  if (!config.enabled) return false;
  if (!config.host.trim()) return false;
  if (config.types.length === 0) return true;
  return config.types.includes(type);
}

@Injectable()
export class EmailConfigService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  /** Raw stored config (includes the real password) — worker use only. */
  async getRaw(): Promise<EmailConfig> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: EMAIL_CONFIG_KEY } });
    return parseEmailConfig(row?.value);
  }

  /** Display config — password masked, never the real secret. */
  async getConfig(): Promise<Omit<EmailConfig, 'password'> & { password: string }> {
    const raw = await this.getRaw();
    return { ...raw, password: maskSecret(raw.password) };
  }

  async setConfig(patch: Partial<EmailConfig>, actor: Actor) {
    const before = await this.getRaw();
    const wanted = patch.password?.trim();
    // empty = keep what is stored; masked = the form echoing it back, not a secret
    const nextPassword = wanted && !looksMasked(wanted) ? wanted : before.password;
    const next: EmailConfig = {
      enabled: patch.enabled === undefined ? before.enabled : patch.enabled === true,
      host: patch.host === undefined ? before.host : patch.host.trim(),
      port: patch.port === undefined ? before.port : Math.min(65535, Math.max(1, Math.round(Number(patch.port) || before.port))),
      secure: patch.secure === undefined ? before.secure : patch.secure === true,
      user: patch.user === undefined ? before.user : patch.user.trim(),
      password: nextPassword,
      passwordSet: nextPassword !== '',
      from: patch.from === undefined ? before.from : patch.from.trim(),
      types: patch.types === undefined ? before.types : patch.types.filter((t) => typeof t === 'string'),
      notifyRequesterOnIntermediate:
        patch.notifyRequesterOnIntermediate === undefined
          ? before.notifyRequesterOnIntermediate
          : patch.notifyRequesterOnIntermediate === true,
    };
    await this.prisma.systemSetting.upsert({
      where: { key: EMAIL_CONFIG_KEY },
      update: { value: JSON.stringify(next) },
      create: { key: EMAIL_CONFIG_KEY, value: JSON.stringify(next) },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'EMAIL_CONFIG_UPDATED', module: 'SETTINGS',
      oldValue: { enabled: before.enabled, host: before.host, port: before.port, passwordSet: before.passwordSet, types: before.types, notifyRequesterOnIntermediate: before.notifyRequesterOnIntermediate },
      newValue: { enabled: next.enabled, host: next.host, port: next.port, passwordSet: next.passwordSet, types: next.types, notifyRequesterOnIntermediate: next.notifyRequesterOnIntermediate },
    });
    return this.getConfig();
  }

  /** Coverage gate read by the workflow engine (P3-4). */
  async notifyRequesterOnIntermediate(): Promise<boolean> {
    return (await this.getRaw()).notifyRequesterOnIntermediate;
  }
}
