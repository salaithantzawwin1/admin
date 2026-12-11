import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { TelegramService } from '../telegram/telegram.service';
import { Actor } from '../org/org.service';
import { normalizeOdoReject, ODO_REJECT_KEY, type OdoRejectTemplates } from './odo-reject-templates';
import { normalizeDriverTemplates, DRIVER_TEMPLATES_KEY, type DriverTemplates } from './driver-templates';
export interface TelegramConfig {
  /** masked for display — the real token never leaves the server */
  botToken: string;
  /** is a token stored at all (the UI cannot tell from the mask) */
  botTokenSet: boolean;
  enabled: boolean;
  webUrl: string;
  /** driver-facing odometer-refusal wording — editable in Settings \u2192 Telegram.
      Placeholders: {stage} {km} {startKm} {lastReturnKm} {lastReturnDate} {reason} */
  odoReject: OdoRejectTemplates;
  /** all other driver-facing wording — editable in Settings -> Driver Messages */
  driverTemplates: DriverTemplates;
}

/**
 * The bot token is a credential: anyone reading it can post as the bot. The API
 * returns only a hint of it, and a value that comes back still carrying the mask
 * is treated as "unchanged" — otherwise the Settings form would save its own
 * placeholder over the real token.
 */
const KEYS = ['telegram.bot_token', 'telegram.enabled', 'telegram.web_url'] as const;

const MASK_CHAR = '•';

function maskToken(token: string): string {
  if (!token) return '';
  return `${MASK_CHAR.repeat(8)}${token.slice(-4)}`;
}

const looksMasked = (value: string) => value.includes(MASK_CHAR);

/** Telegram bot configuration — same storage pattern as the AD/LDAP settings. */
@Injectable()
export class TelegramConfigService {
  constructor(private prisma: PrismaService, private audit: AuditService, private telegram: TelegramService) {}

  async getConfig(): Promise<TelegramConfig> {
    const rows = await this.prisma.systemSetting.findMany({ where: { key: { in: [...KEYS, ODO_REJECT_KEY, DRIVER_TEMPLATES_KEY] } } });
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const token = map['telegram.bot_token'] ?? '';
    let stored: Partial<OdoRejectTemplates> | null = null;
    try { stored = map[ODO_REJECT_KEY] ? (JSON.parse(map[ODO_REJECT_KEY]) as Partial<OdoRejectTemplates>) : null; } catch { stored = null; }
    let storedDriver: Partial<DriverTemplates> | null = null;
    try { storedDriver = map[DRIVER_TEMPLATES_KEY] ? (JSON.parse(map[DRIVER_TEMPLATES_KEY]) as Partial<DriverTemplates>) : null; } catch { storedDriver = null; }
    return {
      botToken: maskToken(token),
      botTokenSet: token !== '',
      enabled: map['telegram.enabled'] === 'true',
      webUrl: map['telegram.web_url'] ?? '',
      odoReject: normalizeOdoReject(stored),
      driverTemplates: normalizeDriverTemplates(storedDriver),
    };
  }

  /** Current refusal templates \u2014 also consumed by TelegramService when it answers the driver. */
  async getOdoRejectTemplates(): Promise<OdoRejectTemplates> {
    return (await this.getConfig()).odoReject;
  }

  /** Current driver templates \u2014 also consumed by TelegramService / FerryTelegramService. */
  async getDriverTemplates(): Promise<DriverTemplates> {
    return (await this.getConfig()).driverTemplates;
  }

  async setConfig(patch: Partial<TelegramConfig>, actor: Actor): Promise<TelegramConfig> {
    const before = await this.getConfig();
    const wanted = patch.botToken?.trim();
    // empty = keep what is stored; masked = the form echoing it back, not a secret
    const nextToken = wanted && !looksMasked(wanted) ? wanted : undefined;
    const nextTpl = patch.odoReject === undefined
      ? undefined
      : JSON.stringify(normalizeOdoReject({ ...before.odoReject, ...patch.odoReject }));
    const nextDriver = patch.driverTemplates === undefined
      ? undefined
      : JSON.stringify(normalizeDriverTemplates({ ...before.driverTemplates, ...patch.driverTemplates }));
    const entries: [string, string | undefined][] = [
      ['telegram.bot_token', nextToken],
      ['telegram.enabled', patch.enabled === undefined ? undefined : String(patch.enabled)],
      ['telegram.web_url', patch.webUrl === undefined ? undefined : patch.webUrl.trim()],
      [ODO_REJECT_KEY, nextTpl],
      [DRIVER_TEMPLATES_KEY, nextDriver],
    ];
    for (const [key, value] of entries) {
      if (value === undefined) continue;
      await this.prisma.systemSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
    }
    // polling loop picks up the new config on its next cycle; also refresh immediately
    this.telegram.invalidateConfig();
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TELEGRAM_CONFIG_UPDATED', module: 'SETTINGS',
      oldValue: { enabled: before.enabled, tokenSet: before.botTokenSet, webUrl: before.webUrl, odoReject: before.odoReject, driverTemplates: before.driverTemplates },
      newValue: { enabled: patch.enabled ?? before.enabled, tokenSet: Boolean(nextToken) || before.botTokenSet, webUrl: patch.webUrl ?? before.webUrl, odoReject: patch.odoReject ?? before.odoReject, driverTemplates: patch.driverTemplates ?? before.driverTemplates },
    });
    return this.getConfig();
  }

  /** Pass-through for the Settings "Send test message" button. */
  sendTest(chatId: string) {
    return this.telegram.sendTest(chatId);
  }

  /** Counts per status for the Joins tab badges (not capped by the list limit). */
  joinCounts() {
    return this.telegram.joinCounts();
  }

  /** Telegram users who /start-ed the bot, waiting for approval. */
  listJoins(status?: string, opts?: { q?: string; page?: number; pageSize?: number }) {
    return this.telegram.listJoins(status, opts);
  }

  /** Move an approved join's chat to a different user/driver (fix wrong assign). */
  reassignJoin(joinId: string, target: { userId?: string; driverId?: string }, actor: { userId: string; username: string }) {
    return this.telegram.reassignJoin(joinId, target, actor);
  }

  /** Approve a join draft — bind to the picked system user or driver. */
  approveJoin(joinId: string, target: { userId?: string; driverId?: string }, actor: { userId: string; username: string }) {
    return this.telegram.approveJoin(joinId, target, actor);
  }

  /** Bind-history timeline for one chat (Settings → Telegram Joins → History). */
  chatHistory(chatId: string) {
    return this.telegram.chatHistory(chatId);
  }

  /** Reject a join draft. */
  rejectJoin(joinId: string, actor: { userId: string; username: string }) {
    return this.telegram.rejectJoin(joinId, actor);
  }

  /** Release an approved chat from its holder (Settings → Telegram Joins → Unbind). */
  unbindJoinChat(joinId: string, actor: { userId: string; username: string }) {
    return this.telegram.unbindJoinChat(joinId, actor);
  }

  /** Permanently delete a join request (Settings → Telegram Joins → Delete). */
  deleteJoin(joinId: string, actor: { userId: string; username: string }) {
    return this.telegram.deleteJoin(joinId, actor);
  }
}
