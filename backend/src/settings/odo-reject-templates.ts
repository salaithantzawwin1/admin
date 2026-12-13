/**
 * Driver-facing odometer-refusal wording (editable, see Settings -> Telegram).
 *
 * Kept in its own module so TelegramService can import it without a cycle:
 * telegram-config.service already depends on TelegramService, so importing
 * the templates from there broke Nest DI (undefined dependency at boot).
 *
 * Stored in system_settings under `telegram.odo_reject.templates` (JSON) and
 * editable by a sysadmin in Settings -> Telegram. Placeholders: {stage} {km}
 * {startKm} {lastReturnKm} {lastReturnDate} {exampleKm} {reason}. The built-in
 * defaults below are byte-identical to the sentences that used to be
 * hard-coded in TelegramService.odoRejectedText.
 */

export interface OdoRejectTemplates {
  /** refused return/start number is below the departure reading */
  belowDeparture: string;
  /** refused start number is below the last recorded return */
  belowLastReturn: string;
  /** the same picture was sent for both readings (CAR-0007/0012) */
  samePhoto: string;
  /** any other refusal */
  generic: string;
}

/** Editable driver message for a refused odometer number (key `telegram.odo_reject.templates`, JSON). */
export const ODO_REJECT_KEY = 'telegram.odo_reject.templates';

/** Built-in wording — used until a sysadmin saves their own in Settings -> Telegram. */
export const DEFAULT_ODO_REJECT_TEMPLATES: OdoRejectTemplates = {
  belowDeparture: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nStart Kilo က \"{startKm} km\" ဖြစ်ပြီး END Kilo က \"{km} km\" ဖြစ်နေလို့ END Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n({reason})",
  belowLastReturn: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nဒီကားရဲ့ နောက်ဆုံး မှတ်တမ်းတင်ထားတဲ့ ပြန်ရောက် Kilo က \"{lastReturnKm} km\" ({lastReturnDate}) ဖြစ်လို့ Start Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n({reason})",
  samePhoto: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nပို့လိုက်တဲ့ ဓာတ်ပုံက အခြားတစ်ဖက်က ဖတ်ထားတဲ့ ပုံနှင့် တူနေပါတယ် — ပုံအသစ် ပြန်ရိုက်ပို့ပါ။\n({reason})",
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

/** Merge a saved/stored template pair over the defaults (missing/blank -> default). */
export function normalizeOdoReject(input: Partial<OdoRejectTemplates> | null | undefined): OdoRejectTemplates {
  return {
    belowDeparture: cleanTpl(input?.belowDeparture, DEFAULT_ODO_REJECT_TEMPLATES.belowDeparture),
    belowLastReturn: cleanTpl(input?.belowLastReturn, DEFAULT_ODO_REJECT_TEMPLATES.belowLastReturn),
    samePhoto: cleanTpl(input?.samePhoto, DEFAULT_ODO_REJECT_TEMPLATES.samePhoto),
    generic: cleanTpl(input?.generic, DEFAULT_ODO_REJECT_TEMPLATES.generic),
  };
}
