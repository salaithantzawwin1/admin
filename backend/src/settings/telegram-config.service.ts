import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { TelegramService } from '../telegram/telegram.service';
import { Actor } from '../org/org.service';
import { normalizeOdoReject, ODO_REJECT_KEY, type OdoRejectTemplates } from './odo-reject-templates';
import { DEFAULT_DRIVER_TEMPLATES, normalizeDriverTemplates, mergeLegacyRefusal, stripDefaultDriverTemplates, DRIVER_TEMPLATES_KEY, DRIVER_TEMPLATES_HISTORY_KEY, type DriverTemplates, type DriverTemplateHistoryEntry } from './driver-templates';
import { MESSAGE_RETENTION_KEY, normalizeMessageRetention, validateMessageRetention, type MessageRetentionConfig } from '../telegram/message-retention';
export interface TelegramConfig {
  /** masked for display — the real token never leaves the server */
  botToken: string;
  /** is a token stored at all (the UI cannot tell from the mask) */
  botTokenSet: boolean;
  enabled: boolean;
  webUrl: string;
  /** auto-clean TTL for an unanswered /car form card, 5–120 minutes (default 30) */
  carFormTtlMinutes: number;
  /** §24.7 item 3 — Admin Telegram retention: info (2h), digests (3h), action alerts (keep) */
  messageRetention: MessageRetentionConfig;
  /** legacy shape of the refusal wording, returned for old API readers.
      The wording itself is edited in Settings -> Driver Messages. */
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
export const CAR_FORM_TTL_KEY = 'telegram.car_form_ttl_minutes';
export const CAR_FORM_TTL_MIN_MINUTES = 5;
export const CAR_FORM_TTL_MAX_MINUTES = 120;
export const CAR_FORM_TTL_DEFAULT_MINUTES = 30;

/** Stored TTL setting → effective minutes: 5–120, else the 30-minute default. */
export function normalizeCarFormTtl(raw: unknown): number {
  const n = Number(String(raw ?? '').replace(/^"|"$/g, ''));
  return Number.isFinite(n) && n >= CAR_FORM_TTL_MIN_MINUTES && n <= CAR_FORM_TTL_MAX_MINUTES
    ? n
    : CAR_FORM_TTL_DEFAULT_MINUTES;
}

const MASK_CHAR = '•';

function maskToken(token: string): string {
  if (!token) return '';
  return `${MASK_CHAR.repeat(8)}${token.slice(-4)}`;
}

const looksMasked = (value: string) => value.includes(MASK_CHAR);

/** Telegram bot configuration — same storage pattern as the AD/LDAP settings. */

/** The Telegram-tab shape (belowDeparture/samePhoto/...) as a view of the
 *  driver-templates refusal fields. Kept so API readers that still read
 *  odoReject get the effective wording; new code reads driverTemplates. */
function odoRejectLegacyView(d: DriverTemplates): OdoRejectTemplates {
  return {
    belowDeparture: d.rejectBelowDeparture,
    belowLastReturn: d.rejectBelowLastReturn,
    samePhoto: d.rejectSamePhotoCar,
    generic: d.rejectGeneric,
  };
}

function diffDriverTemplates(a: DriverTemplates, b: DriverTemplates): string[] {
  return (Object.keys(DEFAULT_DRIVER_TEMPLATES) as Array<keyof DriverTemplates>).filter((k) => a[k] !== b[k]);
}
@Injectable()
export class TelegramConfigService {
  constructor(private prisma: PrismaService, private audit: AuditService, private telegram: TelegramService) {}

  async getConfig(): Promise<TelegramConfig> {
    const rows = await this.prisma.systemSetting.findMany({ where: { key: { in: [...KEYS, ODO_REJECT_KEY, DRIVER_TEMPLATES_KEY, CAR_FORM_TTL_KEY, MESSAGE_RETENTION_KEY] } } });
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const token = map['telegram.bot_token'] ?? '';
    let stored: Partial<OdoRejectTemplates> | null = null;
    try { stored = map[ODO_REJECT_KEY] ? (JSON.parse(map[ODO_REJECT_KEY]) as Partial<OdoRejectTemplates>) : null; } catch { stored = null; }
    let storedDriver: Partial<DriverTemplates> | null = null;
    try { storedDriver = map[DRIVER_TEMPLATES_KEY] ? (JSON.parse(map[DRIVER_TEMPLATES_KEY]) as Partial<DriverTemplates>) : null; } catch { storedDriver = null; }
    // Legacy odo-reject row (Settings -> Telegram, before the move to Driver
    // Messages): fold its custom refusal wording into the driver templates so
    // nothing an admin saved is lost. mergeLegacyRefusal is the one rule;
    // the bot loader uses it too.
    const effectiveDriver = mergeLegacyRefusal(
      storedDriver,
      stored ? {
        rejectBelowDeparture: stored.belowDeparture,
        rejectBelowLastReturn: stored.belowLastReturn,
        rejectGeneric: stored.generic,
        rejectSamePhotoCar: stored.samePhoto,
      } : null,
    );
    return {
      botToken: maskToken(token),
      botTokenSet: token !== '',
      enabled: map['telegram.enabled'] === 'true',
      webUrl: map['telegram.web_url'] ?? '',
      carFormTtlMinutes: normalizeCarFormTtl(map[CAR_FORM_TTL_KEY]),
      messageRetention: normalizeMessageRetention(map[MESSAGE_RETENTION_KEY]),
      odoReject: odoRejectLegacyView(effectiveDriver),
      driverTemplates: effectiveDriver,
    };
  }

  /** Current driver templates \u2014 also consumed by TelegramService / FerryTelegramService. */
  async getDriverTemplates(): Promise<DriverTemplates> {
    return (await this.getConfig()).driverTemplates;
  }

  /** Driver wording change log (newest first, capped at 30). */
  async getDriverTemplateHistory(): Promise<DriverTemplateHistoryEntry[]> {
    return this.readDriverHistory();
  }

  private async readDriverHistory(): Promise<DriverTemplateHistoryEntry[]> {
    try {
      const row = await this.prisma.systemSetting.findUnique({ where: { key: DRIVER_TEMPLATES_HISTORY_KEY } });
      const parsed = row?.value ? JSON.parse(row.value) : [];
      return Array.isArray(parsed) ? (parsed as DriverTemplateHistoryEntry[]) : [];
    } catch {
      return [];
    }
  }

  /** Drop the old Telegram-tab refusal row once Driver Messages saves its own map. */
  private async clearLegacyOdoRejectRow(): Promise<void> {
    try {
      await this.prisma.systemSetting.delete({ where: { key: ODO_REJECT_KEY } });
    } catch { /* row absent, or a test mock without delete */ }
  }

  private async appendDriverHistory(
    before: DriverTemplates,
    after: DriverTemplates,
    actor: Actor,
    restoredFrom?: string,
  ): Promise<DriverTemplateHistoryEntry[]> {
    const history = await this.readDriverHistory();
    const changed = diffDriverTemplates(before, after);
    if (changed.length === 0) return history;
    let by = actor.username;
    try {
      const u = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { fullName: true } });
      if (u?.fullName) by = u.fullName;
    } catch { /* keep the username */ }
    const entry: DriverTemplateHistoryEntry = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      by,
      byUsername: actor.username,
      changed,
      before,
      ...(restoredFrom ? { restoredFrom } : {}),
    };
    const next = [entry, ...history].slice(0, 30);
    const value = JSON.stringify(next);
    await this.prisma.systemSetting.upsert({
      where: { key: DRIVER_TEMPLATES_HISTORY_KEY },
      update: { value },
      create: { key: DRIVER_TEMPLATES_HISTORY_KEY, value },
    });
    return next;
  }

  /** Put back the wording as it was before the chosen history entry (logged as a new change). */
  async restoreDriverTemplateVersion(versionId: string, actor: Actor) {
    const history = await this.readDriverHistory();
    const entry = history.find((h) => h.id === versionId);
    if (!entry || !entry.before) throw new Error('Wording history entry not found');
    const before = await this.getConfig();
    const restored = normalizeDriverTemplates(entry.before);
    const value = JSON.stringify(stripDefaultDriverTemplates(restored));
    await this.prisma.systemSetting.upsert({ where: { key: DRIVER_TEMPLATES_KEY }, update: { value }, create: { key: DRIVER_TEMPLATES_KEY, value } });
    await this.clearLegacyOdoRejectRow();
    this.telegram.invalidateConfig();
    const nextHistory = await this.appendDriverHistory(before.driverTemplates, restored, actor, entry.id);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TELEGRAM_DRIVER_TEMPLATES_RESTORED', module: 'SETTINGS',
      oldValue: { driverTemplates: before.driverTemplates },
      newValue: { driverTemplates: restored, restoredFrom: entry.id },
    });
    return { config: await this.getConfig(), history: nextHistory };
  }

  async setConfig(patch: Partial<TelegramConfig>, actor: Actor): Promise<TelegramConfig> {
    const before = await this.getConfig();
    const wanted = patch.botToken?.trim();
    // empty = keep what is stored; masked = the form echoing it back, not a secret
    const nextToken = wanted && !looksMasked(wanted) ? wanted : undefined;
    // odoReject is the legacy Settings -> Telegram shape: still accepted (old
    // clients/tests) and folded into the driver-templates row. The UI no
    // longer sends it — Settings -> Driver Messages is the only editor now.
    const nextTpl = patch.odoReject === undefined
      ? undefined
      : JSON.stringify(stripDefaultDriverTemplates(normalizeDriverTemplates({ ...before.driverTemplates, rejectBelowDeparture: patch.odoReject.belowDeparture ?? before.driverTemplates.rejectBelowDeparture, rejectBelowLastReturn: patch.odoReject.belowLastReturn ?? before.driverTemplates.rejectBelowLastReturn, rejectGeneric: patch.odoReject.generic ?? before.driverTemplates.rejectGeneric, rejectSamePhotoCar: patch.odoReject.samePhoto ?? before.driverTemplates.rejectSamePhotoCar })));
    // Driver Messages sends the whole map (or {} for Reset): an empty map means
    // "back to built-in defaults", any other map merges over the current wording.
    const nextDriver = patch.driverTemplates === undefined
      ? undefined
      : JSON.stringify(stripDefaultDriverTemplates(
          Object.keys(patch.driverTemplates).length === 0
            ? DEFAULT_DRIVER_TEMPLATES
            : normalizeDriverTemplates({ ...before.driverTemplates, ...patch.driverTemplates }),
        ));
    const driverValue = nextTpl ?? nextDriver;
    let nextTtl: string | undefined;
    if (patch.carFormTtlMinutes !== undefined) {
      const mins = Number(patch.carFormTtlMinutes);
      if (!Number.isInteger(mins) || mins < CAR_FORM_TTL_MIN_MINUTES || mins > CAR_FORM_TTL_MAX_MINUTES) {
        throw new BadRequestException(`Car form auto-clean minutes must be a whole number between ${CAR_FORM_TTL_MIN_MINUTES} and ${CAR_FORM_TTL_MAX_MINUTES}`);
      }
      nextTtl = String(mins);
    }
    let nextRetention: MessageRetentionConfig | undefined;
    if (patch.messageRetention !== undefined) {
      const m = patch.messageRetention as Partial<MessageRetentionConfig>;
      const candidate: MessageRetentionConfig = {
        infoTtlMinutes: m.infoTtlMinutes ?? before.messageRetention.infoTtlMinutes,
        digestTtlMinutes: m.digestTtlMinutes ?? before.messageRetention.digestTtlMinutes,
        actionTtlMinutes: m.actionTtlMinutes ?? before.messageRetention.actionTtlMinutes,
      };
      const err = validateMessageRetention(candidate);
      if (err) throw new BadRequestException(err);
      nextRetention = candidate;
    }
    const entries: [string, string | undefined][] = [
      ['telegram.bot_token', nextToken],
      ['telegram.enabled', patch.enabled === undefined ? undefined : String(patch.enabled)],
      ['telegram.web_url', patch.webUrl === undefined ? undefined : patch.webUrl.trim()],
      [CAR_FORM_TTL_KEY, nextTtl],
      [MESSAGE_RETENTION_KEY, nextRetention === undefined ? undefined : JSON.stringify(nextRetention)],
      // a legacy odoReject patch wins over a driverTemplates patch in the same call
      [DRIVER_TEMPLATES_KEY, driverValue],
    ];
    for (const [key, value] of entries) {
      if (value === undefined) continue;
      await this.prisma.systemSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
    }
    // the new Driver Messages editor owns the refusal wording now: the old
    // Telegram-tab row must not resurrect custom text after a reset/default save
    if (patch.driverTemplates !== undefined) await this.clearLegacyOdoRejectRow();
    // polling loop picks up the new config on its next cycle; also refresh immediately
    this.telegram.invalidateConfig();
    const after = await this.getConfig();
    if (driverValue !== undefined && diffDriverTemplates(before.driverTemplates, after.driverTemplates).length > 0) {
      await this.appendDriverHistory(before.driverTemplates, after.driverTemplates, actor);
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TELEGRAM_CONFIG_UPDATED', module: 'SETTINGS',
      oldValue: { enabled: before.enabled, tokenSet: before.botTokenSet, webUrl: before.webUrl, carFormTtlMinutes: before.carFormTtlMinutes, messageRetention: before.messageRetention, odoReject: before.odoReject, driverTemplates: before.driverTemplates },
      newValue: { enabled: patch.enabled ?? before.enabled, tokenSet: Boolean(nextToken) || before.botTokenSet, webUrl: patch.webUrl ?? before.webUrl, carFormTtlMinutes: nextTtl === undefined ? before.carFormTtlMinutes : Number(nextTtl), messageRetention: nextRetention ?? before.messageRetention, odoReject: patch.odoReject ?? before.odoReject, driverTemplates: patch.driverTemplates ?? before.driverTemplates },
    });
    return after;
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
