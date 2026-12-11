import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { TelegramService } from '../telegram/telegram.service';
import { Actor } from '../org/org.service';

export interface OdoRejectTemplates {
  /** refused return/start number is below the departure (or last return) reading */
  belowDeparture: string;
  /** refused start number is below the last recorded return */
  belowLastReturn: string;
  /** any other refusal */
  generic: string;
}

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
}

const KEYS = ['telegram.bot_token', 'telegram.enabled', 'telegram.web_url'] as const;

/** Editable driver message for a refused odometer number (key `telegram.odo_reject.templates`, JSON). */
export const ODO_REJECT_KEY = 'telegram.odo_reject.templates';

/** Built-in wording — used until a sysadmin saves their own in Settings \u2192 Telegram. */
export const DEFAULT_ODO_REJECT_TEMPLATES: OdoRejectTemplates = {
  belowDeparture: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nStart Kilo က \"{startKm} km\" ဖြစ်ပြီး END Kilo က \"{km} km\" ဖြစ်နေလို့ END Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n({reason})",
  belowLastReturn: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nဒီကားရဲ့ နောက်ဆုံး မှတ်တမ်းတင်ထားတဲ့ ပြန်ရောက် Kilo က \"{lastReturnKm} km\" ({lastReturnDate}) ဖြစ်လို့ Start Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n({reason})",
  generic: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ — {reason}\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းကို စစ်ပြီး ပြန်ရိုက်ထည့်ပါ သို့မဟုတ် /cancel",
};

/** Fill {placeholder} slots. Unknown slots stay as typed, so a typo is visible, never silent. */
export function fillTemplate(tpl: string, values: Record<string, string>): string {
  return tpl.replace(/\{(\w+)\}/g, (m0, name) => (name in values ? values[name] : m0));
}

/** One optional template field: only a non-empty string overrides the current text. */
function cleanTpl(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.trim() !== '' ? v : fallback;
}

/** Merge a saved/stored template pair over the defaults (missing/blank \u2192 default). */
export function normalizeOdoReject(input: Partial<OdoRejectTemplates> | null | undefined): OdoRejectTemplates {
  return {
    belowDeparture: cleanTpl(input?.belowDeparture, DEFAULT_ODO_REJECT_TEMPLATES.belowDeparture),
    belowLastReturn: cleanTpl(input?.belowLastReturn, DEFAULT_ODO_REJECT_TEMPLATES.belowLastReturn),
    generic: cleanTpl(input?.generic, DEFAULT_ODO_REJECT_TEMPLATES.generic),
  };
}

/**
 * The bot token is a credential: anyone reading it can post as the bot. The API
 * returns only a hint of it, and a value that comes back still carrying the mask
 * is treated as "unchanged" — otherwise the Settings form would save its own
 * placeholder over the real token.
 */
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
    const rows = await this.prisma.systemSetting.findMany({ where: { key: { in: [...KEYS, ODO_REJECT_KEY] } } });
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const token = map['telegram.bot_token'] ?? '';
    let stored: Partial<OdoRejectTemplates> | null = null;
    try { stored = map[ODO_REJECT_KEY] ? (JSON.parse(map[ODO_REJECT_KEY]) as Partial<OdoRejectTemplates>) : null; } catch { stored = null; }
    return {
      botToken: maskToken(token),
      botTokenSet: token !== '',
      enabled: map['telegram.enabled'] === 'true',
      webUrl: map['telegram.web_url'] ?? '',
      odoReject: normalizeOdoReject(stored),
    };
  }

  /** Current refusal templates \u2014 also consumed by TelegramService when it answers the driver. */
  async getOdoRejectTemplates(): Promise<OdoRejectTemplates> {
    return (await this.getConfig()).odoReject;
  }

  async setConfig(patch: Partial<TelegramConfig>, actor: Actor): Promise<TelegramConfig> {
    const before = await this.getConfig();
    const wanted = patch.botToken?.trim();
    // empty = keep what is stored; masked = the form echoing it back, not a secret
    const nextToken = wanted && !looksMasked(wanted) ? wanted : undefined;
    const nextTpl = patch.odoReject === undefined
      ? undefined
      : JSON.stringify(normalizeOdoReject({ ...before.odoReject, ...patch.odoReject }));
    const entries: [string, string | undefined][] = [
      ['telegram.bot_token', nextToken],
      ['telegram.enabled', patch.enabled === undefined ? undefined : String(patch.enabled)],
      ['telegram.web_url', patch.webUrl === undefined ? undefined : patch.webUrl.trim()],
      [ODO_REJECT_KEY, nextTpl],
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
      oldValue: { enabled: before.enabled, tokenSet: before.botTokenSet, webUrl: before.webUrl, odoReject: before.odoReject },
      newValue: { enabled: patch.enabled ?? before.enabled, tokenSet: Boolean(nextToken) || before.botTokenSet, webUrl: patch.webUrl ?? before.webUrl, odoReject: patch.odoReject ?? before.odoReject },
    });
    return this.getConfig();
  }

  /** Pass-through for the Settings "Send test message" button. */
  sendTest(chatId: string) {
    return this.telegram.sendTest(chatId);
  }

  /** Telegram users who /start-ed the bot, waiting for approval. */
  listJoins(status?: string) {
    return this.telegram.listJoins(status);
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
