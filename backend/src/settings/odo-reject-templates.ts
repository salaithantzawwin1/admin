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
  belowDeparture: "⚠️ ပြန်ရောက် odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ\nစထွက်ချိန် odometer ဂဏန်းက \"{startKm} km\" ဖြစ်နေသဖြင့် ပြန်ရောက် ဂဏန်း {km} km သည် စထွက်ချိန်ထက် နည်းနေပါသည်။\nမှန်သော ပြန်ရောက် odometer ဂဏန်းအသစ်နှင့် ဒက်ရှ်ဘုတ် ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။ ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။\n(ပယ်ဖျက်ရန် /cancel ဟု ရိုက်ပါ)",
  belowLastReturn: "⚠️ စထွက်ချိန် odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ\nကားရဲ့ နောက်ဆုံး မှတ်တမ်းတင်ထားသော ပြန်ရောက် odometer ဂဏန်းက \"{lastReturnKm} km\" ({lastReturnDate}) ဖြစ်သဖြင့် စထွက်ချိန် ဂဏန်း {km} km သည် ၎င်းထက် နည်းနေပါသည်။\nမှန်သော စထွက်ချိန် odometer ဂဏန်းအသစ်နှင့် ဒက်ရှ်ဘုတ် ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။ ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။\n(Administration က ယခင်မှတ်တမ်းကို ပြင်ရန် လိုပါက အကြောင်းကြားပါ — ပယ်ဖျက်ရန် /cancel)",
  samePhoto: "⚠️ {stage} odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ\nပို့လိုက်သော ဓာတ်ပုံသည် အခြားတစ်ဖက် odometer အတွက် အသုံးပြုထားသော ဓာတ်ပုံနှင့် တူနေပါသည် — ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံအသစ် ပြန်ရိုက်ပြီး ဂဏန်းနှင့်အတူ ပို့ပါ။\n(ပယ်ဖျက်ရန် /cancel)",
  generic: "⚠️ {stage} odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ — {reason}\nမှန်သော ဂဏန်းအသစ်နှင့် odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ — ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။ ပယ်ဖျက်ရန် /cancel",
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
    belowDeparture: "⚠️ ပြန်ရောက် odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ\nစထွက်ချိန် odometer ဂဏန်းက \"{startKm} km\" ဖြစ်နေသဖြင့် ပြန်ရောက် ဂဏန်း {km} km သည် စထွက်ချိန်ထက် နည်းနေပါသည်။\nမှန်သော ပြန်ရောက် odometer ဂဏန်းအသစ်နှင့် ဒက်ရှ်ဘုတ် ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။ ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။\n(ပယ်ဖျက်ရန် /cancel ဟု ရိုက်ပါ)",
    belowLastReturn: "⚠️ စထွက်ချိန် odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ\nကားရဲ့ နောက်ဆုံး မှတ်တမ်းတင်ထားသော ပြန်ရောက် odometer ဂဏန်းက \"{lastReturnKm} km\" ({lastReturnDate}) ဖြစ်သဖြင့် စထွက်ချိန် ဂဏန်း {km} km သည် ၎င်းထက် နည်းနေပါသည်။\nမှန်သော စထွက်ချိန် odometer ဂဏန်းအသစ်နှင့် ဒက်ရှ်ဘုတ် ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။ ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။\n(Administration က ယခင်မှတ်တမ်းကို ပြင်ရန် လိုပါက အကြောင်းကြားပါ — ပယ်ဖျက်ရန် /cancel)",
    samePhoto: "⚠️ {stage} odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ\nပို့လိုက်သော ဓာတ်ပုံသည် အခြားတစ်ဖက် odometer အတွက် အသုံးပြုထားသော ဓာတ်ပုံနှင့် တူနေပါသည် — ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံအသစ် ပြန်ရိုက်ပြီး ဂဏန်းနှင့်အတူ ပို့ပါ။\n(ပယ်ဖျက်ရန် /cancel)",
    generic: "⚠️ {stage} odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ — {reason}\nမှန်သော ဂဏန်းအသစ်နှင့် odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ — ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။ ပယ်ဖျက်ရန် /cancel",
  };
}
