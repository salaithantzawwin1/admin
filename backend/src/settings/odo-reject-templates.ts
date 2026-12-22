/**
 * fillTemplate + the legacy refusal-template shape. The refusal wording
 * itself now lives in driver-templates.ts (Settings -> Driver Messages);
 * this module stays because every Telegram service imports fillTemplate
 * from here, and TelegramConfigService still reads the one legacy
 * settings row under `telegram.odo_reject.templates`.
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

/** Legacy settings key for the refusal wording (read-only now). */
export const ODO_REJECT_KEY = 'telegram.odo_reject.templates';

/** Built-in wording. Kept for the legacy view tests; production defaults live in driver-templates.ts. */
export const DEFAULT_ODO_REJECT_TEMPLATES: OdoRejectTemplates = {
  belowDeparture: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nStart Kilo က \"{startKm} km\" ဖြစ်ပြီး END Kilo က \"{km} km\" ဖြစ်နေလို့ END Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n({reason})",
  belowLastReturn: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nဒီကားရဲ့ နောက်ဆုံး မှတ်တမ်းတင်ထားတဲ့ ပြန်ရောက် Kilo က \"{lastReturnKm} km\" ({lastReturnDate}) ဖြစ်လို့ Start Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n({reason})",
  samePhoto: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nပို့လိုက်တဲ့ ဓာတ်ပုံက အခြားတစ်ဖက်က ဖတ်ထားတဲ့ ပုံနှင့် တူနေပါတယ် — ပုံအသစ် ပြန်ရိုက်ပို့ပါ။\n({reason})",
  generic: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ — {reason}\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းကို စစ်ပြီး ပြန်ရိုက်ထည့်ပါ သို့မဟုတ် /cancel",
};

/** Fill {placeholder} slots. Unknown slots stay as typed, so a typo is visible, never silent. */
export function fillTemplate(tpl: string, values: Record<string, string | number>): string {
  return tpl.replace(/\{(\w+)\}/g, (m0, name) => (name in values ? String(values[name]) : m0));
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
