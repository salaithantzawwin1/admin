/**
 * Driver-facing error copy (Myanmar).
 *
 * Backend services throw English technical messages so that Administration
 * (audit rows, rejected-photo reasons, CarPanel) keeps the exact cause. The
 * driver's Telegram message must NOT show those raw English strings: this module
 * converts the known guard reasons into one short Burmese explanation that says
 * what happened and what to do next. Unknown reasons fall back to a safe Burmese
 * sentence instead of leaking English internals.
 */

function kmText(value: string): string {
  return value;
}

/** Odometer/ferry reading guards: below start, below last return, above max trip, same photo, etc. */
export function driverReadingReason(reason: string): string | null {
  const raw = String(reason ?? '').trim();
  if (!raw) return null;

  let m = /^(?:Return|Handover) reading \(([\d,]+) km\) cannot be less than the departure reading \(([\d,]+) km\)/.exec(raw);
  if (m) {
    const km = kmText(m[1]);
    const start = kmText(m[2]);
    return `ပြန်ရောက် odometer ဂဏန်း ${km} km သည် စထွက်ချိန် odometer ဂဏန်း ${start} km ထက် နည်းနေပါသည်။ ပြန်ရောက် odometer ဂဏန်းကို စစ်ပြီး မှန်သော ဂဏန်းနှင့် odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။`;
  }

  m = /^(?:Departure|Start) reading \(([\d,]+) km\) is below the last recorded return of (.+?) \(([\d,]+) km on ([^)]+)\)/.exec(raw);
  if (m) {
    const km = kmText(m[1]);
    const vehicle = m[2];
    const last = kmText(m[3]);
    const date = m[4];
    return `စထွက်ချိန် odometer ဂဏန်း ${km} km သည် ကား ${vehicle} ၏ နောက်ဆုံး မှတ်တမ်းတင်ထားသော ပြန်ရောက် odometer ဂဏန်း ${last} km (${date}) ထက် နည်းနေပါသည်။ စထွက်ချိန် ဂဏန်းကို စစ်ပါ — မှန်ပါက ယခင်မှတ်တမ်းကို Administration က ပြင်ပေးပါမည်။`;
  }

  m = /^(?:Departure|Start) reading \(([\d,]+) km\) is more than (\d+) km above the last recorded return of (.+?) \(([\d,]+) km on ([^)]+)\)/.exec(raw);
  if (m) {
    const km = kmText(m[1]);
    const max = m[2];
    const vehicle = m[3];
    const last = kmText(m[4]);
    const date = m[5];
    return `စထွက်ချိန် odometer ဂဏန်း ${km} km သည် ကား ${vehicle} ၏ နောက်ဆုံး မှတ်တမ်း ပြန်ရောက် odometer ဂဏန်း ${last} km (${date}) ထက် ${max} km ထက်ပို မြင့်နေပါသည်။ ဂဏန်း သို့မဟုတ် ကားအမှတ် မှန်/မမှန် စစ်ပါ။`;
  }

  m = /^Return reading \(([\d,]+) km\) is more than (\d+) km above the departure reading \(([\d,]+) km\)/.exec(raw);
  if (m) {
    const km = kmText(m[1]);
    const max = m[2];
    const start = kmText(m[3]);
    return `ပြန်ရောက် odometer ဂဏန်း ${km} km သည် စထွက်ချိန် odometer ဂဏန်း ${start} km ထက် ${max} km ထက်ပို မြင့်နေပါသည်။ ဂဏန်း သို့မဟုတ် ကားအမှတ် မှန်/မမှန် စစ်ပါ။`;
  }

  m = /^Departure reading is already recorded \(([\d,]+) km\)/.exec(raw);
  if (m) {
    return `စထွက်ချိန် odometer ဂဏန်း ${m[1]} km ကို မှတ်တမ်းတင်ပြီးသားဖြစ်ပါသည် — ခရီးစဉ် စတင်ပြီးဖြစ်သဖြင့် ထပ်မှတ်ရန် မလိုပါ။`;
  }

  m = /^Return reading is already recorded \(([\d,]+) km\)/.exec(raw);
  if (m) {
    return `ပြန်ရောက် odometer ဂဏန်း ${m[1]} km ကို မှတ်တမ်းတင်ပြီးသားဖြစ်ပါသည် — ခရီးစဉ် ပိတ်ပြီးဖြစ်သဖြင့် ထပ်မှတ်ရန် မလိုပါ။`;
  }

  m = /^(?:the )?return reading cannot be less than the departure(?: \((\d[\d,]*) km\))?/i.exec(raw);
  if (m) {
    const start = m[1] ? ` (${m[1]} km)` : '';
    return `ပြန်ရောက် odometer ဂဏန်းသည် စထွက်ချိန် odometer ဂဏန်း${start} ထက် နည်းနေပါသည် — မှန်သော ပြန်ရောက် odometer ဂဏန်းကို ပြန်ပို့ပါ။`;
  }
  if (/old refused photo/i.test(raw)) {
    return `ဒီဓာတ်ပုံသည် ယခင်က ပယ်ခံရသော ဓာတ်ပုံဟောင်း ဖြစ်ပါသည် — ဓာတ်ပုံအဟောင်းကို ပြန်မသုံးပါ။ odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ဂဏန်းနှင့် တွဲပြီး ပို့ပါ။`;
  }
  if (/same photo as the other reading/i.test(raw)) {
    return `ဒီဓာတ်ပုံသည် အခြားတစ်ဖက် odometer အတွက် အသုံးပြုထားသော ဓာတ်ပုံနှင့် တူနေပါသည် — ဤအတွက် odometer ဓာတ်ပုံအသစ် ပြန်ရိုက်ပို့ပါ။`;
  }
  if (/^Departure reading cannot be above the return reading already recorded/i.test(raw)) {
    return `စထွက်ချိန် odometer ဂဏန်းသည် မှတ်တမ်းတင်ပြီးသား ပြန်ရောက် odometer ဂဏန်းထက် မမြင့်ရပါ။`;
  }
  if (/^Send the odometer photo and the number to record the departure/i.test(raw)) {
    return `စထွက်ချိန် odometer မှတ်တမ်းတင်ရန် ဓာတ်ပုံနှင့် ဂဏန်း နှစ်ခုလုံး လိုအပ်ပါသည်။`;
  }
  if (/^Send the return odometer number to close the trip/i.test(raw)) {
    return `ခရီးစဉ် ပိတ်ရန် ပြန်ရောက် odometer ဂဏန်းကို ရိုက်ထည့်ပါ (ဓာတ်ပုံပါလျှင် ပိုကောင်းသည် — သို့သော် ဂဏန်းက ခရီးစဉ်ကို ပိတ်သည်)။`;
  }
  if (/^Enter the odometer reading as whole kilometres/i.test(raw)) {
    return `odometer ဂဏန်းကို ကိန်းပြည့် ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ။`;
  }
  if (/^Photo too large \(max 5 MB\)/i.test(raw)) {
    return `ဓာတ်ပုံ ကြီးလွန်းပါသည် (အများဆုံး 5 MB) — ပိုသေးသော ဓာတ်ပုံ ပို့ပါ။`;
  }
  const smallPixels = /^The odometer photo is too small \(this one is (\d+)×(\d+) px\)/i.exec(raw);
  if (smallPixels) {
    return `odometer ဓာတ်ပုံက သေးငယ်လွန်းပါသည် (ဤပုံမှာ ${smallPixels[1]}×${smallPixels[2]} px) — အနည်းဆုံး အတိုဘက် 200 px နှင့် စုစုပေါင်း 80,000 pixels ရှိရပါမည်။ မှန်သော odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။`;
  }
  const smallFile = /^That image is too small to be an odometer photo \((\d+) KB\)/i.exec(raw);
  if (smallFile) {
    return `odometer ဓာတ်ပုံဖိုင် သေးငယ်လွန်းပါသည် (${smallFile[1]} KB) — အနည်းဆုံး 10 KB နှင့် အတိုဘက် 200 px / စုစုပေါင်း 80,000 pixels ရှိသော ဓာတ်ပုံ ပို့ပါ။`;
  }
  if (/^The odometer photo must be a JPEG, PNG or WebP image/i.test(raw)) {
    return `odometer ဓာတ်ပုံသည် JPEG, PNG သို့မဟုတ် WebP ဖြစ်ရပါမည်။`;
  }
  if (/^Attach a photo of the odometer/i.test(raw)) {
    return `odometer ဓာတ်ပုံကို ပူးတွဲပို့ပါ။`;
  }
  if (/^Odometer handler not ready/i.test(raw)) {
    return `odometer မှတ်တမ်းတင်မှု ယာယီမရပါ — ခဏနေမှ ပြန်ကြိုးစားပါ။`;
  }
  return null;
}

/** Odometer rejection reason in Burmese for the driver's Telegram message. */
export function driverOdoRejectReason(reason: string): string {
  return (
    driverReadingReason(reason) ??
    `odometer ဂဏန်း သို့မဟုတ် ဓာတ်ပုံကို လက်မခံနိုင်ပါ — ဂဏန်းနှင့် odometer ဓာတ်ပုံအသစ်ကို ပြန်စစ်ပြီး ပို့ပါ။`
  );
}

/** Ferry guard/validation errors in Burmese for the driver's Telegram message. */
export function driverFerryReason(reason: string): string {
  const raw = String(reason ?? '').trim();
  if (!raw) return `ဖယ်ရီခရီးစဉ်ကို ဆက်လုပ်မရပါ — Administration ကို အကြောင်းကြားပါ။`;

  const reading = driverReadingReason(raw);
  if (reading) return reading;

  let m = /^(.+?) is (ON_LEAVE|INACTIVE)\b/.exec(raw);
  if (m) {
    const label = m[2] === 'ON_LEAVE' ? 'ခွင့်ယူထားသူ' : 'ပိတ်ထားသူ';
    return `${m[1]} သည် ${label} ဖြစ်နေသဖြင့် ဖယ်ရီခရီး မစနိုင်ပါ။`;
  }
  m = /^(.+?) still has an open ferry trip(?: \(started (.+?) UTC\))?/i.exec(raw);
  if (m) {
    const since = m[2] ? ` (${m[2]} UTC တွင် စတင်)` : '';
    return `${m[1]} တွင် မပိတ်ရသေးသော ဖယ်ရီခရီးစဉ် ရှိပါသည်${since} — ရုံးပြန်ရောက်မှတ်တမ်း သို့မဟုတ် ပယ်ဖျက်ပြီးမှ ထပ်စနိုင်ပါသည်။`;
  }
  m = /^(.+?) is on a car assignment right now/i.exec(raw);
  if (m) {
    return `${m[1]} သည် ကားခရီးစဉ်တစ်ခုတွင် ရှိနေပါသည် — ထိုခရီးစဉ်၏ Back at Office ကို အရင်လုပ်ပြီးမှ ဖယ်ရီစနိုင်ပါသည်။`;
  }
  m = /^(.+?) is still bringing an old car back/i.exec(raw);
  if (m) {
    return `${m[1]} သည် ကားအဟောင်းကို ရုံးသို့ ပြန်ပို့ရန် ကျန်နေပါသည် — Back at Office ကို အရင် မှတ်တမ်းတင်ပါ။`;
  }
  if (/^That ferry trip belongs to another driver/i.test(raw)) {
    return `ဒီဖယ်ရီခရီးစဉ်သည် အခြားယာဉ်မောင်းတစ်ဦး၏ ခရီးစဉ်ဖြစ်ပါသည်။`;
  }
  m = /^This ferry trip is already (.+)$/i.exec(raw);
  if (m) {
    return `ဖယ်ရီခရီးစဉ်သည် ${m[1]} ဖြစ်နေပြီဖြစ်သဖြင့် ဆက်လုပ်မရပါ။`;
  }
  if (/^Ferry trip not found/i.test(raw)) return `ဖယ်ရီခရီးစဉ် မတွေ့ပါ။`;
  if (/^Driver not found/i.test(raw)) return `ယာဉ်မောင်း မတွေ့ပါ။`;
  if (/^Vehicle not found/i.test(raw)) return `ကား မတွေ့ပါ။`;

  // Vehicle-side guards: name the car when the service included it.
  m = /^(.+?) (?:is |was )?(?:out on an assignment|just went out on an assignment|out on an assignment in that window)/i.exec(raw);
  if (m) return `ကား ${m[1]} သည် ကားခရီးစဉ်တွင် ရှိနေပါသည် — ထိုခရီးစဉ် ပြီးဆုံးမှ ဖယ်ရီစနိုင်ပါသည်။`;
  m = /^(.+?) is still returning from an old trip/i.exec(raw);
  if (m) return `ကား ${m[1]} သည် အဟောင်းခရီးစဉ်မှ ရုံးပြန်လာရန် ကျန်နေပါသည် — Back at Office ကို အရင် မှတ်တမ်းတင်ပါ။`;
  m = /^(.+?) (?:is already out on another ferry trip|just started another ferry trip)/i.exec(raw);
  if (m) return `ကား ${m[1]} သည် အခြားဖယ်ရီခရီးစဉ်တွင် ရှိနေပါသည်။`;
  m = /^(.+?) .*pick a car that is in service/i.exec(raw);
  if (m) return `ကား ${m[1]} သည် ယခု အသုံးမပြုနိုင်သော အခြေအနေဖြစ်ပါသည် — အသုံးပြုနိုင်သော ကား ရွေးပါ။`;

  return `ဖယ်ရီခရီးစဉ်ကို ဆက်လုပ်မရပါ — Administration ကို အကြောင်းကြားပါ။`;
}

/** Issue-report errors in Burmese; unknown errors use the Settings fallback. */
export function driverIssueReason(reason: string, fallback: string): string {
  const raw = String(reason ?? '').trim();
  if (!raw) return fallback;

  let m = /^Only IN_PROGRESS requests can report an issue \(current: ([^)]+)\)/i.exec(raw);
  if (m) return `ခရီးစဉ် အခြေအနေမှာ ${m[1]} ဖြစ်နေသဖြင့် ပြဿနာ တင်ပြ၍ မရပါ — ခရီးစဉ် စတင်ပြီးမှသာ တင်ပြနိုင်ပါသည်။`;
  if (/^No active assignment to report an issue for/i.test(raw)) {
    return `ပြဿနာ တင်ပြရန် တာဝန်ပေးထားသော ကားခရီးစဉ် မရှိပါ။`;
  }
  if (/^An issue is already reported/i.test(raw)) {
    return `ပြဿနာကို တင်ပြထားပြီးဖြစ်ပါသည် — Administration မှ အစားထိုးကား စီစဉ်နေပါသည်။`;
  }
  if (/^Handover in progress/i.test(raw)) {
    return `ယာဉ်မောင်း လွှဲပြောင်းမှု လုပ်ဆောင်နေဆဲဖြစ်သဖြင့် ပြဿနာ တင်ပြမရပါ — Take Over / Hand Over ပြီးဆုံးအောင် လုပ်ပါ။`;
  }
  if (/^Report issue after departure/i.test(raw)) {
    return `ကားမထွက်ခွာမီ ပြဿနာ တင်ပြ၍ မရပါ — မထွက်ခွာမီသာ Release သို့မဟုတ် cancel လုပ်ပါ။`;
  }
  if (/^Enter the car A end odometer with its photo/i.test(raw)) {
    return `odometer ဓာတ်ပုံနှင့် ပြီးဆုံး odometer ဂဏန်းကို အတူတကွ ပို့ပါ။`;
  }
  if (/^Enter the car A end odometer/i.test(raw)) {
    return `ကား A ၏ ပြီးဆုံး odometer ဂဏန်းကို ကိန်းပြည့် ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ။`;
  }
  if (/^Attach the odometer photo/i.test(raw)) {
    return `odometer ဓာတ်ပုံကို ပူးတွဲပို့ပါ။`;
  }
  return fallback;
}
