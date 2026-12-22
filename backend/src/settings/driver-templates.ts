/**
 * Driver-facing Telegram wording (editable, see Settings -> Driver Messages).
 *
 * Kept in its own module so TelegramService / FerryTelegramService can import
 * it without a cycle (telegram-config.service already depends on
 * TelegramService). Stored in system_settings under
 * `telegram.driver.templates` (JSON); a sysadmin edits it in Settings ->
 * Driver Messages. Blank/missing fields fall back to the built-in defaults
 * below, which are byte-identical to the sentences that used to be hard-coded
 * in TelegramService / FerryTelegramService.
 *
 * Placeholders (filled per message, unknown ones stay visible):
 *  {docNumber} {km} {stageAction} {reason} {name} {vehicleNo} {from} {to}
 *  {kmPart} {timePart} {hours}
 *
 * NOTE: the assignment CARD body (route/vehicle/stages) is data-driven
 * layout, not wording, and tests pin its shape — it stays in code. The card's
 * free-text sentences (cardGuide / cardNotedPrompt) and its button labels
 * (btnNoted / btnReady / btnBackAtOffice / btnLate / btnRequesterArrived /
 * btnRequesterArrivedDone / btnBothTrips) are editable here. One label uses
 * {time}: the done state of the requester-arrived button.
 * Everything else — the driver's odometer ask/record/cancel/fail prompts and
 * the /ferry prompts — is editable too. The CAR odometer-refusal templates
 * (below/start guards) also live HERE (rejectBelowDeparture /
 * rejectBelowLastReturn / rejectGeneric); together with rejectSamePhotoCar
 * they are filled by odoRejectedText with {stage} {km} {startKm}
 * {lastReturnKm} {lastReturnDate} {exampleKm} {reason}.
 *
 * NOTE: odo-reject-templates.ts stays only for fillTemplate (all
 * services import it) and the legacy row key; the default refusal
 * wording now lives HERE. TelegramConfigService and the bot loader
 * both fold the legacy odo-reject row in (mergeLegacyRefusal below),
 * so saved refusal wording is never lost.
 */

export interface DriverTemplates {
  askReadyHead: string;
  askBackHead: string;
  askConfirmPhotoNumber: string;
  askConfirmButtonOk: string;
  askConfirmButtonFix: string;
  askNumberKnown: string;
  askNumberFirst: string;
  askNumberKept: string;
  askSendNumberOnly: string;
  askNumberOnlyWithPhoto: string;
  bareNumberKept: string;
  recordSuccessReady: string;
  recordSuccessBack: string;
  confirmRecorded: string;
  cancelDone: string;
  photoTooBig: string;
  photoGetFailed: string;
  photoReceivedAskNumber: string;
  photoConfirmText: string;
  fixNumberPrompt: string;
  fixNumberToast: string;
  confirmExpiredToast: string;
  confirmNoNumberToast: string;
  confirmDoneToast: string;
  confirmFailedToast: string;
  rejectRetryPrompt: string;
  rejectBelowDeparture: string;
  rejectBelowLastReturn: string;
  rejectGeneric: string;
  rejectSamePhotoCar: string;
  rejectSamePhotoFerry: string;
  gateReadyFirstToast: string;
  gateReadyToast: string;
  gateBackToast: string;
  bothNeedOdoToast: string;
  bothDoneToast: string;
  bothConfirmToast: string;
  ackNoted: string;
  ackReady: string;
  ackBack: string;
  cardGuide: string;
  cardNotedPrompt: string;
  // --- assignment card body headings ---
  cardTitle: string;
  cardPickupLabel: string;
  cardDestinationLabel: string;
  btnNoted: string;
  btnReady: string;
  btnBackAtOffice: string;
  btnLate: string;
  btnRequesterArrived: string;
  btnRequesterArrivedDone: string;
  btnBothTrips: string;
  etaAskPrompt: string;
  etaMinutes30: string;
  etaMinutes60: string;
  etaMinutes180: string;
  retaMinutes30: string;
  retaMinutes60: string;
  retaMinutes120: string;
  etaCustomButton: string;
  etaCustomPrompt: string;
  etaChooseToast: string;
  etaTypeTimeToast: string;
  toastAssignmentNotFound: string;
  toastNoPermission: string;
  toastInvalidRequest: string;
  toastTripFinished: string;
  toastDelayBadRequest: string;
  toastNotRequester: string;
  toastTripFinishedDelay: string;
  toastTripFinishedEta: string;
  // --- remaining toasts (Phase 2b) ---
  toastNoDelayAsk: string;
  toastEnterTime: string;
  toastEtaMovedDone: string;
  toastAlreadyRecorded: string;
  toastOdoReadyPartial: string;
  toastStaleMessage: string;
  toastEtaPrompt: string;
  toastEtaInvalid: string;
  cardCancelledBanner: string;
  cardCancelledBy: string;
  cardCancelledButtonsDead: string;
  msgReceivedAck: string;
  ferryCancelButton: string;
  ferryCommandWhileOdoPending: string;
  ferryNotDriver: string;
  ferryAskPhoto: string;
  ferryAskNumber: string;
  ferryAskReturnPhoto: string;
  ferryNoCars: string;
  ferryCancelAfterStart: string;
  ferryPickCar: string;
  ferryDriverBlocked: string;
  ferryStartNumberMissing: string;
  ferryCancelled: string;
  ferryReturnHead: string;
  ferryLongOpen: string;
  ferryReturnDone: string;
  ferryReturnNewTrip: string;
  ferryStartDone: string;
  ferryError: string;
  ferryRejectedOdoNudge: string;
  // --- auto-nudge (ferry reminders) ---
  ferryNudgeOpen: string;
  ferryNudgeReturn: string;
  // --- requester / trip notifications (mirrorToUser + in-app) ---
  tripCompletedTitle: string;
  tripCompletedBody: string;
  driverNotedAdminTitle: string;
  driverNotedAdminBody: string;
  driverNotedRequesterTitle: string;
  driverNotedRequesterBody: string;
  carReadyRequesterTitle: string;
  carReadyRequesterBody: string;
  carReadyAdminTitle: string;
  carReadyAdminBody: string;
  carAvailableTitle: string;
  carAvailableBody: string;
  requesterArrivedTitle: string;
  requesterArrivedBody: string;
  noShowTitle: string;
  noShowBody: string;
  etaLateTitle: string;
  etaLateBody: string;
  etaMovedTitle: string;
  etaMovedBody: string;
  // --- phase 2a: driver-facing delay/ETA notifications ---
  delayDriverTitle: string;
  delayDriverBody: string;
  etaDriverMovedTitle: string;
  etaDriverMovedBody: string;
  // --- phase 2c: remaining card bodies & error messages ---
  meetingCommandDenied: string;
  odoStageStart: string;
  odoStageEnd: string;
  odoFailFallback: string;
  carReadyTitle: string;
  carReadyPrompt: string;
  rlate15Button: string;
  rlate30Button: string;
  retaCardTitle: string;
  retaCardEtaLine: string;
  retaCardPrompt: string;
  cardPassengersLabel: string;
  cardRequesterLabel: string;
  cardTripInstructionLabel: string;
  cardEtaLabel: string;
  cardSpecialRequestLabel: string;
  cardSharedTripHeading: string;
  cardStageNoted: string;
  cardStageReady: string;
  cardStageBack: string;
  cardMapLink: string;
  delayByRequester: string;
  delayByAdmin: string;
  requesterDelayConfirmText: string;
  requesterDelayToast: string;
  verdictLate: string;
  verdictEarly: string;
  verdictOnTime: string;
  requesterArrivedToast: string;
  noShowAdminSuffix: string;
  noShowDriverTitle: string;
  noShowDriverNote: string;
  noShowToastAlready: string;
  noShowToastSent: string;
  delayErrReleased: string;
  delayErrNotArrived: string;
  delayErrInvalid: string;
  errGeneric: string;
  etaErrNotStarted: string;
  etaErrOnlyForward: string;
  etaErrInvalid: string;
  requesterEtaMovedText: string;
  btnRequesterNoShow: string;
  // --- phase 2d: ferry & trip reminders ---
  ferryAdminCancelled: string;
  ferryAdminClosed: string;
  ferryAdminEdited: string;
  ferryWhatNumberOnly: string;
  ferryWhatPhotoAndNumber: string;
  ferryRejectedReasonFallback: string;
  ferrySummaryFooter: string;
  ferryReturnPhotoMissing: string;
  unitMinutes: string;
  unitHours: string;
  reminderOdoReady: string;
  reminderOdoBack: string;
  reminderNoted: string;
  tripExpiredTitle: string;
  tripExpiredBodyAssigned: string;
  tripExpiredBodyNoCar: string;
  tripExpiredMirrorTitle: string;
  tripExpiredMirrorBody: string;
  windowEndingRequesterTitle: string;
  windowEndingRequesterBody: string;
  reminderWindowEndingDriver: string;
  reminderWindowEndingAdminTitle: string;
  reminderWindowEndingAdminBody: string;
  etaFooterNote: string;
  reminderOverdueDriver: string;
}

export const DRIVER_TEMPLATES_KEY = 'telegram.driver.templates';

/** Resolve templates from a TelegramService-like object, falling back to defaults when it is absent (tests, optional deps). */
export async function resolveDriverTemplates(
  src?: { driverTemplates?: () => Promise<DriverTemplates> } | null,
): Promise<DriverTemplates> {
  try {
    return src?.driverTemplates ? await src.driverTemplates() : DEFAULT_DRIVER_TEMPLATES;
  } catch {
    return DEFAULT_DRIVER_TEMPLATES;
  }
}

/** Built-in wording — used until a sysadmin saves their own in Settings. */
export const DEFAULT_DRIVER_TEMPLATES: DriverTemplates = {
  askReadyHead: "🚦 Ready — {docNumber}\nခရီးမစရသေးပါ — ကားမထွက်ခွာမီ odometer (ကီလိုမီတာ) ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷\n(ဓာတ်ပုံ + ဂဏန်း နှစ်ခုလုံး ပြီးမှ \"Ready\" မှတ်တမ်းတင်မည်)\n⚠️ Requester ဆီကို Ready မပို့သေးပါ။",
  askBackHead: "🏁 ရုံးပြန်ရောက် — {docNumber}\nပြန်ရောက်ချိန် odometer ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷\n(ဓာတ်ပုံ + ဂဏန်း နှစ်ခုလုံး ပြီးမှ ခရီးစဉ် ပိတ်မည်)",
  askConfirmPhotoNumber: "📷 {docNumber} — သင်ပို့ထားတဲ့ ဓာတ်ပုံနှင့် ဂဏန်း {km} ကို မှတ်ထားပါတယ်။\nကိုက်ညီပါသလား? ✓ နှိပ်လိုက်ရင် {stageAction} ကို မှတ်တမ်းတင်မည်။",
  askConfirmButtonOk: "✓ မှန်တယ် — မှတ်တမ်းတင်",
  askConfirmButtonFix: "✏️ ဂဏန်း ပြင်",
  askNumberKnown: "ဂဏန်း {km} ကို မှတ်ထားပြီးပါပြီ — ဓာတ်ပုံပဲ ပို့ပါ (မှားရင် /cancel နှိပ်ပြီး ပြန်ရိုက်ပါ)",
  askNumberFirst: "ပြီးရင် ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210)။ /cancel ဖြင့် ပယ်ဖျက်နိုင်သည်။",
  askNumberKept: "🔢 ဂဏန်း {km} ကို မှတ်ထားပါတယ် — ယခု odometer ဓာတ်ပုံကို ပို့ပါ 📷\n(ဓာတ်ပုံ မပို့နိုင်ရင် Administration က နောက်မှ ဖြည့်နိုင်သည် — ဂဏန်း မပျောက်ပါ)",
  askSendNumberOnly: "🔢 ဂဏန်းသက်သက် ရိုက်ထည့်ပါ သို့မဟုတ် odometer ဓာတ်ပုံကို ပို့ပါ (/cancel ဖြင့် ပယ်ဖျက်)",
  askNumberOnlyWithPhoto: "🔢 ဂဏန်းသက်သက် ရိုက်ထည့်ပါ (ဥပမာ: 45210)",
  bareNumberKept: "🔢 ဂဏန်း {km} ကို မှတ်ထားပါတယ် — ဒါပေမယ့် odometer မှတ်တမ်းတင်ဖို့ \"🚦 Ready\" သို့မဟုတ် \"🏁 Back at Office\" ကို အရင်နှိပ်ပါ။\nပြီးရင် ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷 (ဂဏန်း ပြန်ရိုက်စရာ မလိုပါ)",
  recordSuccessReady: "✅ Odometer {km} km မှတ်တမ်းတင်ပြီး — ကျေးဇူးတင်ပါသည်\n🚦 ခရီးစဉ် စတင်ပြီး (Ready)\n📨 Requester ဆီကို Ready ပို့လိုက်ပါပြီ။",
  recordSuccessBack: "✅ Odometer {km} km မှတ်တမ်းတင်ပြီး — ကျေးဇူးတင်ပါသည်\n🏁 ရုံးပြန်ရောက် မှတ်တမ်းတင်ပြီး (Back at Office)",
  confirmRecorded: "✅ Odometer {km} km မှတ်တမ်းတင်ပြီး",
  cancelDone: "🛣️ Odometer ထည့်သွင်းမှု ပယ်ဖျက်ပြီး — Administration မှ နောက်မှ ထည့်နိုင်သည်",
  photoTooBig: "⚠️ ဓာတ်ပုံ ကြီးလွန်းသည် (အများဆုံး 5 MB) — သေးငယ်သော ဓာတ်ပုံ ပြန်ပို့ပါ",
  photoGetFailed: "⚠️ ဓာတ်ပုံ မရယူနိုင်ပါ — ထပ်ပို့ပါ",
  photoReceivedAskNumber: "✅ ဓာတ်ပုံ ရပါပြီ — ယခု odometer ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210)",
  photoConfirmText: "📷 ဓာတ်ပုံ ရပါပြီ — သင်ရိုက်ထည့်ထားတဲ့ ဂဏန်း {km} နှင့် ဒီဓာတ်ပုံ ကိုက်ညီပါသလား?",
  fixNumberPrompt: "🔢 မှန်ကန်တဲ့ odometer ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) — ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ",
  fixNumberToast: "ဂဏန်း ပြန်ရိုက်ပါ",
  confirmExpiredToast: "အချိန်ကုန်သွားပြီ — ဂဏန်း ပြန်ရိုက်ပါ",
  confirmNoNumberToast: "မှတ်တမ်းတင် မရပါ — ဂဏန်း ပြန်ရိုက်ပါ",
  confirmDoneToast: "မှတ်တမ်းတင်ပြီး",
  confirmFailedToast: "မှတ်တမ်းတင် မရပါ",
  rejectBelowDeparture: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nStart Kilo က \"{startKm} km\" ဖြစ်ပြီး END Kilo က \"{km} km\" ဖြစ်နေလို့ END Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n({reason})",
  rejectBelowLastReturn: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nဒီကားရဲ့ နောက်ဆုံး မှတ်တမ်းတင်ထားတဲ့ ပြန်ရောက် Kilo က \"{lastReturnKm} km\" ({lastReturnDate}) ဖြစ်လို့ Start Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n({reason})",
  rejectGeneric: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ — {reason}\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းကို စစ်ပြီး ပြန်ရိုက်ထည့်ပါ သို့မဟုတ် /cancel",
  rejectRetryPrompt: "⚠️ {reason} — ဂဏန်း ပြန်ရိုက်ပါ သို့မဟုတ် /cancel",
  rejectSamePhotoCar: "⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ\nပို့လိုက်တဲ့ ဓာတ်ပုံက အခြားတစ်ဖက်က ဖတ်ထားတဲ့ ပုံနှင့် တူနေပါတယ် — ပုံအသစ် ပြန်ရိုက်ပို့ပါ။\n({reason})",
  rejectSamePhotoFerry: "⚠️ {stage} — ပို့လိုက်တဲ့ ဓာတ်ပုံက အခြားတစ်ဖက်က ဖတ်ထားတဲ့ ပုံနှင့် တူနေပါတယ်\nစထွက်ချိန် (Start) ဆိုရင် ပုံအသစ် ပြန်ရိုက်ပို့ပါ။ ပြန်ရောက်ချိန် (End) ဆိုရင် ဂဏန်းကို ရိုက်ထည့်ပါ — ဂဏန်းနဲ့တင် ပိတ်လိုက်ပါမယ်၊ ပုံကို Administration က နောက်မှ စစ်ပါမယ်။\n({reason})",
  gateReadyFirstToast: "🛣️ မထွက်ခွာမီ odometer ဓာတ်ပုံ + ဂဏန်း (Ready) အရင်ပြီးပါ — ပြီးမှ Back at Office",
  gateReadyToast: "🛣️ Ready မမှတ်ရသေးပါ — Requester ဆီကို Ready မပို့သေးပါ။ odometer ဓာတ်ပုံ + ဂဏန်း အရင်ပို့ပါ",
  gateBackToast: "🏁 မပြီးသေးပါ — ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း အရင်ပို့ပါ",
  bothNeedOdoToast: "🛣️ ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း အရင်ပို့ပါ — ပြီးမှ BOTH နှိပ်ပါ",
  bothDoneToast: "✅ ရုံးပြန်ရောက် — ခရီးစဉ် နှစ်ခုလုံး ပြီးပါပြီ",
  bothConfirmToast: "ခရီးစဉ် နှစ်ခုလုံး ပြီးကြောင်း အတည်ပြုရန် ထပ်နှိပ်ပါ",
  ackNoted: "✓ လက်ခံပြီး — Administration ကို အသိပေးပြီးပါပြီ",
  ackReady: "🚦 ကား အသင့် — တောင်းခံသူနှင့် Administration ကို အသိပေးပြီးပါပြီ",
  ackBack: "🏁 ရုံးပြန်ရောက် — ကား ပြန်လွတ်ပါပြီ",
  cardGuide: "📌 ထွက်ခွာမီ \"🚦 Ready\" နှိပ်ပြီး odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ။ ရုံးပြန်ရောက်ရင် \"🏁 Back at Office\" နှိပ်ပြီး ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ။ ဓာတ်ပုံနဲ့ ဂဏန်း နှစ်ခုလုံး ပြီးမှ အဆင့် မှတ်တမ်းတင်မည်။ မနှိပ်ဘဲထားခဲ့ရင် window ကုန်ပြီး မကြာမီ အလိုအလျောက် ပိတ်သွားမည်။",
  cardNotedPrompt: "ခရီးစဉ်ကို လက်ခံကြောင်း သိရအောင် \"✓ Noted\" ကို နှိပ်ပါ။",
  cardTitle: "🚗 ကား တာဝန်ပေးအပ်ပြီး — {doc} · {destination}",
  cardPickupLabel: "📍 ကားထွက်မည့်နေရာ: {pickup}",
  cardDestinationLabel: "🗺 သွားရမည့်နေရာ: {destination}",
  btnNoted: "✓ Noted",
  btnReady: "🚦 Ready",
  btnBackAtOffice: "🏁 Back at Office",
  btnLate: "⏰ နောက်ကျ",
  btnRequesterArrived: "✅ Requester ရောက်ပြီ",
  btnRequesterArrivedDone: "✅ Requester ရောက်ပြီ · {time}",
  btnBothTrips: "🏁 Back at Office — BOTH trips",
  etaAskPrompt: "⏰ ဘယ်လောက်နောက်ကျမလဲ? — ကား ပြန်ရောက်မယ့် ခန့်မှန်းချိန် (ETA) ကို Administration နှင့် တောင်းခံသူ သိရမည်။",
  etaMinutes30: "+30 မိနစ်",
  etaMinutes60: "+1 နာရီ",
  etaMinutes180: "+3 နာရီ",
  retaMinutes30: "⏰ +၃၀ မိနစ်",
  retaMinutes60: "⏰ +၁ နာရီ",
  retaMinutes120: "⏰ +၂ နာရီ",
  etaCustomButton: "✏️ အချိန်ကိုယ်တိုင်ရေး",
  etaCustomPrompt: "✏️ ပြန်ရောက်မယ့် အချိန်ကို ရေးပါ — (ဥပမာ: 15:30 သို့မဟုတ် 3:30pm)",
  etaChooseToast: "နောက်ကျမည့် အချိန်ကို ရွေးပါ",
  etaTypeTimeToast: "အချိန်ကို ရိုက်ထည့်ပါ",
  toastAssignmentNotFound: "ခရီးစဉ် တာဝန်ပေးမှု မတွေ့ပါ",
  toastNoPermission: "ခွင့်ပြုချက် မရှိပါ",
  toastInvalidRequest: "မမှန်ကန်သော တောင်းခံမှု",
  toastTripFinished: "ခရီးစဉ် ပြီးသွားပါပြီ",
  toastDelayBadRequest: "မမှန်ကန်သော delay တောင်းခံမှု",
  toastNotRequester: "ခွင့်ပြုချက် မရှိပါ — ဒီခရီးစဉ်ရဲ့ တောင်းခံသူ မဟုတ်ပါ",
  toastTripFinishedDelay: "ခရီးစဉ် ပြီးသွားပါပြီ — delay မှတ်လို့ မရတော့ပါ",
  toastTripFinishedEta: "ခရီးစဉ် ပြီးသွားပါပြီ — ပြန်ရောက်ချိန် ရွှေ့လို့ မရတော့ပါ",
  toastNoDelayAsk: "ဒီခရီးစဉ်မှာ စောင့်ခိုင်းမှု မ\u200cရှိပါ",
  toastEnterTime: "အချိန်ကို ရိုက်ထည့်ပါ",
  toastEtaMovedDone: "✅ ပြန်ရောက်ချိန် ရွှေ့ပြီး — Driver နှင့် Administration ကို အသိပေးပြီ",
  toastAlreadyRecorded: "✅ မှတ်တမ်းတင်ပြီးသား",
  toastOdoReadyPartial: "⚠️ Odometer မှတ်တမ်းတင်ပြီး — ဒါပေမယ့် Ready မမှတ်ရသေးပါ။ Requester ဆီကို Ready မပို့သေးပါ။ Administration ကို အကြောင်းကြားပါ။",
  toastStaleMessage: "⚠️ ဒီ message က ဟောင်းသွားပါပြီ — အသစ်ဆုံး assignment message ကို သုံးပါ",
  toastEtaPrompt: "✏️ ပြန်ရောက်မယ့် အချိန်ကို ရေးပါ — (ဥပမာ: 15:30 သို့မဟုတ် 3:30pm၊ မိနစ်: 45)",
  toastEtaInvalid: "❌ အချိန်မထောက်ခံပါ — 15:30 / 3:30pm သို့မဟုတ် မိနစ် (45) လိုမျိုး ရေးပါ။",
  cardCancelledBanner: "❌ <b>ပယ်ဖျက်လိုက်ပါပြီ — {docNumber}</b>",
  cardCancelledBy: "<i>{byWhom} ပယ်ဖျက်လိုက်သည်{commentPart}</i>",
  cardCancelledButtonsDead: "<i>ဒီ card ရဲ့ ခလုတ်တွေ အသုံးမပြုတော့ပါ — ကား ပြန်လွှတ်ပြီးပါပြီ။</i>",
  msgReceivedAck: "✓ မှတ်တမ်းတင်ပြီး",
  ferryCancelButton: "✖️ ပယ်ဖျက်",
  ferryCommandWhileOdoPending: "⚠️ Odometer မှတ်တမ်း မပြီးသေးပါ — ဓာတ်ပုံ + ဂဏန်း ပို့ပါ (ပြီးမှ /ferry)၊ ဒါမှမဟုတ် /cancel",
  ferryNotDriver: "⛔ /ferry ကို ယာဉ်မောင်း အကောင့်သာ အသုံးပြုနိုင်သည်",
  ferryAskPhoto: "📷 မထွက်ခွာမီ odometer ဓာတ်ပုံကို ပို့ပါ",
  ferryAskNumber: "🔢 ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · /cancel ဖြင့် ပယ်ဖျက်",
  ferryAskReturnPhoto: "🏁 ရုံးပြန်ရောက် — odometer ဓာတ်ပုံကို ပို့ပါ",
  ferryNoCars: "🚫 ယခု အားနေသော ကား မရှိပါ — Administration ကို အကြောင်းကြားပါ",
  ferryCancelAfterStart: "ℹ️ ဖယ်ရီ စတင်မှု ပြီးစီးထားပြီ — ရုံးပြန်ရောက် ဓာတ်ပုံ သို့မဟုတ် ဂဏန်းကို ပြန်ပို့ပါ။ မှားယွင်းမှုရှိပါက Administration ကို အကြောင်းကြားပါ",
  ferryPickCar: "🚐 <b>ကား ရွေးပါ</b>",
  ferryDriverBlocked: "⛔ {name} — ခွင့်ယူထားသူ / ပိတ်ထားသူ ဖြစ်နေသဖြင့် ဖယ်ရီ ခရီး မစနိုင်ပါ",
  ferryStartNumberMissing: "🔢 Start ဂဏန်း မရောက်သေးပါ — ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · ပြီးမှ ရုံးပြန်လာချိန် ဓာတ်ပုံ ပို့ပါ",
  ferryCancelled: "🚫 ဖယ်ရီ ခရီးစဉ် ပယ်ဖျက်ပြီး — {vehicleNo}",
  ferryReturnHead: "🏁 ရုံးပြန်ရောက် — {vehicleNo}",
  ferryLongOpen: "⏱ {hours} နာရီကြာ ထွက်ခွာနေသည်",
  ferryReturnDone: "✅ ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} {from} → {to} km{kmPart}{timePart}",
  ferryReturnNewTrip: "ခရီးအသစ် စဖို့ /ferry ရိုက်ပါ",
  ferryStartDone: "✅ မှတ်တမ်းတင်ပြီး — {vehicleNo} · ထွက်ခွာ {km} km\nရုံးပြန်ရောက်ရင် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ (/ferry ထပ်ရိုက်ဖို့ မလို)",
  ferryError: "⛔ {reason}",
  ferryRejectedOdoNudge: "⏳ <b>သတိပေးချက် — {vehicleNo}</b>\nသင့် odometer ဂဏန်း {km} ကို လက်မခံရပါ — {reason}။\nဒါကြောင့် ဖယ်ရီ ခရီးစဉ်ရဲ့ ဂဏန်း မမှတ်ရသေးပါ။\n\nမှန်သော ဂဏန်းကို ဒီ chat ထဲ ရိုက်ထည့်ပါ (ဓာတ်ပုံ ထပ်ပို့ရန် မလို)။\n(မလုပ်တော့ရင် /cancel — Administration က ဆက်လုပ်နိုင်ပါတယ်)",
  ferryNudgeOpen: "⏳ ဖယ်ရီ ခရီးစဉ် မပြီးသေးပါ — {what}။ ဆက်ပို့ပါ သို့မဟုတ် /cancel ဖြင့် ပယ်ဖျက်ပါ။",
  ferryNudgeReturn: "🏁 {vehicleNo} ဖြင့် ထွက်ထားတာ {hours} နာရီ ရှိပါပြီ — ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ (/ferry ထပ်ရိုက်ဖို့ မလို)။",
  tripCompletedTitle: "✅ Trip completed — {doc}",
  tripCompletedBody: "Driver is back at office — the car request was closed automatically.",
  driverNotedAdminTitle: "✓ {driverName} noted {doc}",
  driverNotedAdminBody: "Driver acknowledged the car assignment.",
  driverNotedRequesterTitle: "✓ Driver noted — {doc}",
  driverNotedRequesterBody: "Driver {driverName} ({vehicleModel} · {vehicleNo}) acknowledged the trip and is on the way. Pickup: {pickup} → {destination}.",
  carReadyRequesterTitle: "🚗 Car is ready — {doc}",
  carReadyRequesterBody: "Driver {driverName} ({vehicleModel} · {vehicleNo}) is ready. Pickup: {pickup} → {destination}.",
  carReadyAdminTitle: "🚦 {driverName} ready — {doc}",
  carReadyAdminBody: "Driver reports the car is ready — the requester has been notified.",
  carAvailableTitle: "🏁 Car available — {doc}",
  carAvailableBody: "{driverName} is back at office — {vehicleNo} is available for the next trip.",
  requesterArrivedTitle: "✅ Requester ရောက်ပြီ — {doc}",
  requesterArrivedBody: "{who} က {minutes} မိနစ် တောင်းခံထားတာ → {arrivedTime} ရောက်တယ် ({verdict})",
  noShowTitle: "⚠️ Requester မ‌လာဘူး — {doc}",
  noShowBody: "{driverName} က {who} မ‌ရောက်ကြောင်း အသိပေးတယ်။",
  etaLateTitle: "⏰ Requester {minutes} min late — {doc}",
  etaLateBody: "{who} asked the driver to wait about {minutes} minutes.",
  etaMovedTitle: "⏰ Requester moved the return ETA — {doc}",
  etaMovedBody: "{who} expects the car back around {until}.",
  delayDriverTitle: "⏰ <b>တောင်းခံသူ {minutes} မိနစ် နောက်ကျမည် — {doc}</b>",
  delayDriverBody: "👤 {who} · ခန့်မှန်း <b>{until}</b> အထိ စောင့်ပါ။",
  etaDriverMovedTitle: "⏰ <b>တောင်းခံသူ ပြန်ရောက်ချိန်ကို ရွှေ့လိုက်သည် — {doc}</b>",
  etaDriverMovedBody: "👤 {who} · ခန့်မှန်း <b>{until}</b> အထိ\n⏱️ ခရီးကို အဲဒီအချိန်အထိ ရှည်ထားသည်။",
  meetingCommandDenied: "⛔ /meeting ကို AMS အကောင့် ချိတ်ထားသူသာ အသုံးပြုနိုင်သည်",
  odoStageStart: "Start (ထွက်ခွာ)",
  odoStageEnd: "End (ရုံးပြန်ရောက်)",
  odoFailFallback: "မှတ်တမ်းတင် မရပါ",
  carReadyTitle: "🚗 <b>ကား အသင့်ဖြစ်ပါပြီ — {doc}</b>",
  carReadyPrompt: "⏰ ကိုယ်တိုင် နောက်ကျမည်ဆိုရင် အောက်က ခလုတ် နှိပ်ပြီး driver ကို အသိပေးပါ — ကားက စောင့်ပါမည်။",
  rlate15Button: "⏰ ၁၅ မိနစ်",
  rlate30Button: "⏰ ၃၀ မိနစ်",
  retaCardTitle: "🚗 <b>ကားထွက်ခွာသွားပါပြီ — {doc}</b>",
  retaCardEtaLine: "🕒 ခန့်မှန်း ပြန်ရောက်ချိန်: <b>{eta}</b>",
  retaCardPrompt: "⏰ ပြန်ရောက်ချိန် နောက်ကျမည်ဆိုရင် အောက်က ခလုတ် နှိပ်ပါ — driver နှင့် Administration ကို အသိပေးပါမည်။",
  cardPassengersLabel: "👥 လူဦးရေ: {passengers}",
  cardRequesterLabel: "👤 တောင်းခံသူ: {name}{phone}",
  cardTripInstructionLabel: "🧭 ခရီးစဉ် ညွှန်ကြားချက်: {instruction}",
  cardEtaLabel: "⏰ ခန့်မှန်း ပြန်ရောက်ချိန်: {eta} ({date})",
  cardSpecialRequestLabel: "⭐ အထူး ညွှန်ကြားချက်: {request}",
  cardSharedTripHeading: "<b>🧑‍🤝‍🧑 ခရီးစဉ် မျှဝေ</b>",
  cardStageNoted: "✓ လက်ခံပြီး · {time}",
  cardStageReady: "🚦 ကား အသင့် · {time}",
  cardStageBack: "🏁 ရုံးပြန်ရောက် · {time}",
  cardMapLink: "🗺 <a href=\"{url}\">မြေပုံတွင် ကြည့်ရန်</a>",
  delayByRequester: "တောင်းခံသူ ကိုယ်တိုင်",
  delayByAdmin: "Administration က",
  requesterDelayConfirmText: "🚗 <b>ကား အသင့်ဖြစ်ပါပြီ — {doc}</b>\n⏰ <b>{minutes} မိနစ် နောက်ကျမည်</b> — {until} အထိ\n✅ Driver ကို အသိပေးပြီး · Administration လည်း သိပါပြီ",
  requesterDelayToast: "✅ Driver ကို {minutes} မိနစ် စောင့်ပါ လို့ အသိပေးလိုက်ပြီ",
  verdictLate: "{min} မိနစ် နောက်ကျ",
  verdictEarly: "{min} မိနစ် စော",
  verdictOnTime: "အချိန်မှန်",
  requesterArrivedToast: "✅ မှတ်တမ်းတင်ပြီး — {verdict}",
  noShowAdminSuffix: " · စောင့်ဆုံးချိန် {until} — ဆုံးဖြတ်ရန်: ဆက်စောင့် / ခရီးစဉ် ပယ်ဖျက်",
  noShowDriverTitle: "⚠️ <b>Requester မ‌လာကြောင်း Administration ကို အသိပေးပြီး — {doc}</b>",
  noShowDriverNote: "<i>ဒီနေရာမှာ စောင့်နေပါ — ဆက်လုပ်မလား ဆုံးဖြတ်ချက် Administration ဆီက လာပါမယ်။</i>",
  noShowToastAlready: "⚠️ မှတ်တမ်းတင်ပြီးသား",
  noShowToastSent: "⚠️ Administration ကို အသိပေးလိုက်ပြီ",
  delayErrReleased: "ကား ပြန်လွှတ်ပြီးပါပြီ — ခရီးစဉ် ပြန်တာဝန်ပေးမှသာ delay မှတ်နိုင်ပါသည်",
  delayErrNotArrived: "ကား မ‌ရောက်သေးပါ — ဒရိုင်ဘာ ရောက်ပြီးမှ စောင့်ခိုင်းနိုင်ပါသည်",
  delayErrInvalid: "မမှန်ကန်သော delay တောင်းခံမှု — ၁၅ သို့မဟုတ် ၃၀ မိနစ်သာ ရွေးနိုင်ပါသည်",
  errGeneric: "မှတ်တမ်းတင်၍ မရပါ — ခဏနေမှ ပြန်ကြိုးစားပါ",
  etaErrNotStarted: "ခရီးစဉ် မ‌စတင်သေးပါ — ကားထွက်ပြီးမှ ပြန်ရောက်ချိန် ရွှေ့နိုင်ပါသည်",
  etaErrOnlyForward: "ပြန်ရောက်ချိန်ကို နောက်ရက်သို့သာ ရွှေ့နိုင်ပါသည် — အချိန်ကို ပြန်စစ်ပါ",
  etaErrInvalid: "မမှန်ကန်သော အချိန် — 15:30 / 3:30pm သို့မဟုတ် မိနစ် (45) လိုမျိုး ရေးပါ",
  requesterEtaMovedText: "⏰ <b>ပြန်ရောက်ချိန် ရွှေ့ပြီး — {doc}</b>\n🕒 ခန့်မှန်း ပြန်ရောက်ချိန်: <b>{until}</b>\n· Driver နှင့် Administration ကို အသိပေးပြီးပါပြီ",
  btnRequesterNoShow: "⚠️ Requester မ‌လာဘူး",
  ferryAdminCancelled: "🚫 ဖယ်ရီ ခရီးစဉ်ကို Administration က ပယ်ဖျက်လိုက်သည် — {text}",
  ferryAdminClosed: "🏁 သင့်ဖယ်ရီ ခရီးစဉ်ကို Administration က ရုံးပြန်ရောက်အဖြစ် ပိတ်လိုက်သည် — {text}",
  ferryAdminEdited: "✏️ Administration က သင့်ဖယ်ရီ ခရီးစဉ်ကို ပြင်လိုက်သည် — {note}",
  ferryWhatNumberOnly: "ဂဏန်း (km) သာ ကျန်သည်",
  ferryWhatPhotoAndNumber: "odometer ဓာတ်ပုံနှင့် ဂဏန်း ကျန်သည်",
  ferryRejectedReasonFallback: "ဂဏန်း မမှန်ပါ",
  ferrySummaryFooter: "<i>မော်တာကားစာရင်း (ferry) အတွက် ဒီစာမှာ နေ့စဉ် အနှစ်ချုပ် ပို့ပါသည် — အသေးစိတ်ကို Fleet → Ferry trips မှာ ကြည့်ပါ။</i>",
  ferryReturnPhotoMissing: "(return photo not on file — Administration may ask for it later)",
  unitMinutes: "မိနစ်",
  unitHours: "နာရီ",
  reminderOdoReady: "⏳ <b>သတိပေးချက် — {doc}</b>\nodometer (kilo) ဓာတ်ပုံနှင့် ဂဏန်း မပို့ရသေးပါ။\nဒါကြောင့် <b>\"🚦 Ready\"</b> ကို မမှတ်ရသေးဘဲ ခရီးစဉ် မစရသေးပါ။\n\nodometer ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷 ပြီးရင် ဂဏန်း ရိုက်ထည့်ပါ။\n(မလုပ်တော့ရင် /cancel — Administration က ဆက်လုပ်နိုင်ပါတယ်)",
  reminderOdoBack: "⏳ <b>သတိပေးချက် — {doc}</b>\nပြန်ရောက် odometer (kilo) ဓာတ်ပုံနှင့် ဂဏန်း မပို့ရသေးပါ။\nဒါကြောင့် <b>\"🏁 Back at Office\"</b> ကို မမှတ်ရသေးဘဲ ခရီးစဉ် မပိတ်ရသေးပါ။\n\nodometer ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷 ပြီးရင် ဂဏန်း ရိုက်ထည့်ပါ။\n(မလုပ်တော့ရင် /cancel — Administration က ဆက်လုပ်နိုင်ပါတယ်)",
  reminderNoted: "⏰ <b>သတိပေးချက် — {doc}</b>\nသင့်ခရီးစဉ်ကို {when} မှာ စတင်ခဲ့ပြီး ဖြစ်ပေမယ့် လက်ခံကြောင်း (acknowledge) မလုပ်ရသေးပါ။\n\n{pickupLine}\n{destLine}\n\nခရီးစဉ်ကို ကြည့်ပြီး <b>\"✓ Noted\"</b> ကို နှိပ်ပေးပါ၊ ဒါမှ Administration က သင်ခရီးစဉ်ကို သိရှိကြောင်း သိပါမယ်။",
  tripExpiredTitle: "Request expired — {doc}",
  tripExpiredBodyAssigned: "A car and driver were assigned, but the trip was never confirmed. The window has passed, so the request was closed — submit a new one if the ride is still needed.",
  tripExpiredBodyNoCar: "No vehicle was assigned before the trip window ended, so the request was closed automatically. Submit a new request if you still need the car.",
  tripExpiredMirrorTitle: "⌛ Request expired — {doc}",
  tripExpiredMirrorBody: "The trip window passed without the request being used, so it was closed automatically. /car နဲ့ အသစ်ပြန်တောင်းနိုင်ပါတယ်။",
  windowEndingRequesterTitle: "⏳ Trip ending soon — {doc}",
  windowEndingRequesterBody: "The vehicle window ends at {when}. The driver was asked to confirm the return time.",
  reminderWindowEndingDriver: "⏳ <b>အချိန်ကုန်တော့မည် — {doc}</b>\nခရီးစဉ်အတွက် ယူထားသော အချိန် (booking window) သည် {when} မှာ ကုန်ဆုံးပါမယ်။\n\nအချိန်မီ ပြန်ရောက်နိုင်မှာလား?\n• ရောက်နိုင်တယ် — ပြန်ရောက်တာနဲ့ သင့်အတွက် သတ်မှတ်ထားတဲ့ ခရီးစဉ်ပေါ်က <b>\"🏁 Back at Office\"</b> ကို နှိပ်ပြီး ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ။\n• နောက်ကျမယ် — <b>\"⏰ နောက်ကျ\"</b> ကို နှိပ်ပြီး ပြန်ရောက်နိုင်မယ့် အချိန်အသစ်ကို အသိပေးပါ၊ ဒါမှ Administration က ကား အပြင်မှာ ရှိနေတုန်းဆိုတာ သိပါမယ်။",
  reminderWindowEndingAdminTitle: "⏳ ခရီးစဉ် အချိန်ကုန်တော့မည် — {doc}",
  reminderWindowEndingAdminBody: "ခရီးစဉ်အတွက် ယူထားသော အချိန် (booking window) သည် {when} မှာ ကုန်ဆုံးပါမယ်။ နောက်ကျမည်ဆိုရင် Administration ကို အသိပေးပါ။",
  etaFooterNote: "<i>⏰ ETA သည် ကား ပြန်ရောက်မည့် ခန့်မှန်းချိန် — Back at Office နှိပ်ပါက အလိုအလျောက် ပျက်ပြယ်မည်။</i>",
  reminderOverdueDriver: "🏁 <b>အချိန်ကျော်နေသည် — {doc}</b>\nခရီးစဉ်အတွက် ယူထားသော အချိန်သည် {when} မှာ ကုန်ဆုံးခဲ့ပြီး ({mins} မိနစ် ကြာပြီ) ခရီးစဉ် မပိတ်ရသေးပါ။\nကား {vehicleNo} ကို ဆက်လက် သိမ်းထားဆဲ ဖြစ်ပါတယ်။\n\nရုံးပြန်ရောက်ပြီဆိုရင် သင့် assignment message ပေါ်က <b>\"🏁 Back at Office\"</b> ကို နှိပ်ပါ — ကား ချက်ချင်း ပြန်လွတ်ပါမယ်။",
};

/** One optional template field: only a non-empty string overrides the current text. */
function cleanTpl(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.trim() !== '' ? v : fallback;
}

/** Merge a saved/stored template set over the defaults (missing/blank -> default). */
/** Fold the old refusal wording under the driver wording, field by field.
 * The old row was edited in Settings -> Telegram before the move. A field set
 * in the current row wins. A blank or missing field falls through to the old
 * words, then to the built-in words. Settings and the bot both use this. */
export function mergeLegacyRefusal(current: Partial<DriverTemplates> | null | undefined, legacy: Partial<DriverTemplates> | null | undefined): DriverTemplates {
  const out = { ...DEFAULT_DRIVER_TEMPLATES };
  const pick = (key: keyof DriverTemplates): string => {
    const cur = current?.[key];
    if (typeof cur === 'string' && cur.trim() !== '') return cur;
    const old = legacy?.[key];
    return typeof old === 'string' && old.trim() !== '' ? old : DEFAULT_DRIVER_TEMPLATES[key];
  };
  for (const key of Object.keys(DEFAULT_DRIVER_TEMPLATES) as Array<keyof DriverTemplates>) {
    out[key] = pick(key);
  }
  return out;
}

export function normalizeDriverTemplates(input: Partial<DriverTemplates> | null | undefined): DriverTemplates {
  const out = { ...DEFAULT_DRIVER_TEMPLATES };
  for (const key of Object.keys(DEFAULT_DRIVER_TEMPLATES) as Array<keyof DriverTemplates>) {
    out[key] = cleanTpl(input?.[key], DEFAULT_DRIVER_TEMPLATES[key]);
  }
  return out;
}
