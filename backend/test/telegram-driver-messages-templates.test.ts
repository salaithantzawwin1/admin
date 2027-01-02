/**
 * Editable driver Telegram wording (Settings -> Driver Messages).
 *
 * Pins:
 *  1. Built-in defaults are byte-identical to the hard-coded sentences.
 *  2. A saved template fills {docNumber}/{km}/{reason} etc.
 *  3. Blank/missing fields fall back to the default (never empty).
 *  4. TelegramConfigService persists/merges driverTemplates (mock prisma).
 *  5. Source pins: telegram.service + ferry service read via driverTemplates()/tpl().
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_DRIVER_TEMPLATES, normalizeDriverTemplates, mergeLegacyRefusal, stripDefaultDriverTemplates } from '../src/settings/driver-templates';
import { fillTemplate } from '../src/settings/odo-reject-templates';
import { TelegramConfigService } from '../src/settings/telegram-config.service';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + '\n    ' + (e as Error).message); process.exitCode = 1; }
}

const EXPECTED_ASK_READY =
  '🚦 Ready — CAR-202612-0036\nခရီးမစရသေးပါ — ကားမထွက်ခွာမီ odometer (ကီလိုမီတာ) ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷\n(ဓာတ်ပုံ + ဂဏန်း နှစ်ခုလုံး ပြီးမှ "Ready" မှတ်တမ်းတင်မည်)\n⚠️ Requester ဆီကို Ready မပို့သေးပါ။';
const EXPECTED_RECORD_BACK =
  '✅ Odometer 342,429 km မှတ်တမ်းတင်ပြီး — ကျေးဇူးတင်ပါသည်\n🏁 ရုံးပြန်ရောက် မှတ်တမ်းတင်ပြီး (Back at Office)';

const NEW_EDITABLE_KEY_GROUPS: Record<string, string[]> = {
  "Notifications — Cars": [
    "carAdminEditedTitle", "carAssignedRequesterTitle", "carAssignedRequesterBody", "carSharedLiveRequesterTitle", "carSharedLiveRequesterBody", "carAssignmentChangedTitle", "carAssignedDriverTitle", "carAssignedDriverBody",
    "carTimeChangedTitle", "carTimeChangedBody", "carTripCompletedTitle", "carTripCompletedBody", "carManualCloseRequesterTitle", "carManualCloseRequesterBody",
  ],
  "Notifications — Trip reminders": [
    "tripStartingSoonTitle", "tripStartingSoonBody", "tripOdometerNotCapturedTitle", "tripOdometerNotCapturedBody", "tripAutoClosedAdminTitle", "tripAutoClosedAdminBody",
    "tripWindowEndedAdminTitle", "tripWindowEndedAdminBody", "tripStartPassedTitle", "tripNoVehicleAssignedTitle", "tripNoVehicleAssignedBody", "tripClosedUnservedTitle",
    "tripOdometerMissingTitle", "tripOdometerMissingBody", "tripServiceDueTitle", "tripServiceDueBody", "tripOverdueTitle", "tripOverdueBody",
    "tripReturnOverdueTitle", "tripReturnOverdueBody",
  ],
  "Notifications — Announcements": [
    "announcementNotifyTitle", "announcementPriorityRaisedTitle",
  ],
  "Notifications — Inventory": [
    "supplyApprovedTitle", "supplyApprovedBody", "supplyBuyingTitle", "supplyBuyingBody", "supplyReadyToCollectTitle", "supplyReadyToCollectBody",
    "supplyOutOfStockTitle", "supplyOutOfStockBody", "supplyHandedOverTitle", "supplyHandedOverBody", "supplyPartlyIssuedTitle", "supplyPartlyIssuedBody",
    "supplyCollectionConfirmedTitle", "supplyCollectionConfirmedBody", "supplyCancelledTitle", "supplyNotFulfilledTitle", "lowStockAlertTitle", "lowStockAlertBody",
    "supplyStillWaitingTitle", "supplyStillWaitingBody", "supplyNotCollectedTitle", "supplyNotCollectedBody",
  ],
  "Notifications — Workflow": [
    "workflowApprovalFallbackTitle", "workflowApprovalFallbackBody", "workflowApprovedIntermediateTitle", "workflowApprovedIntermediateBody", "workflowApprovedAutoAdminTitle", "workflowApprovedAutoAdminBody",
    "workflowApprovedFinalTitle", "workflowApprovedFinalBody", "workflowRejectedTitle", "workflowReturnedTitle", "workflowWithdrawnTitle", "workflowWithdrawnBody",
    "workflowCancelledByAdminTitle", "workflowCancelledByAdminBody", "workflowEscalatedRequesterTitle", "workflowEscalatedRequesterBody", "workflowUrgentSlaRequesterTitle", "workflowUrgentSlaRequesterBody",
    "workflowHeadStepPassedTitle", "workflowHeadStepPassedBody",
  ],
  "Notifications — Procurement": [
    "procurementPricingNeededBody", "procurementPricedTitle", "procurementPricedBody", "procurementCategoryCorrectedTitle", "procurementCategoryCorrectedBody",
  ],
  "Notifications — Purchase orders": [
    "poGoodsReceivedTitle", "poItemsArrivedTitle", "poItemsArrivedBody", "poRequestCompleteTitle",
  ],
  "Notifications — Fleet": [
    "fleetAbsenceTitle", "fleetAbsenceBody",
  ],
  "Notifications — Delegations": [
    "delegationReceivedTitle", "delegationReceivedBody",
  ],
  "Trip & ferry admin digests": [
    "digDayTitle", "digDayHeld", "digDayNoBack", "digDayMileage", "digDayFooter", "digShiftTitle",
    "digShiftOnRoad", "digShiftDelayed", "digShiftToday", "digShiftBlocked", "digShiftDistance", "digWeeklyTitle",
    "digWeeklyPerVehicle", "digWeeklyFlagged", "digFerryTitle", "digFerryStarted", "digFerryReturned", "digFerryOpen",
    "digFerryCorrected", "digFerryCancelled", "digFerrySummary",
  ],
  "Remaining notifications & digest items": [
    "digDayHeldItem", "digDayNoBackItem", "digDayMileageItem", "digDayLate", "digShiftOnRoadItem", "digShiftDelayedItem",
    "digShiftTodayItem", "digShiftBlockedItem", "digShiftDistanceItem", "digWeeklyItem", "digMore", "digFerryStartedItem",
    "digFerryReturnedItem", "digFerryOpenItem", "digFerryCorrectedItem", "digFerryCancelledItem", "digFerryOpenStatePhoto", "digFerryOpenStateMissing",
    "digFerryOpenStateOut", "digFerryLate", "digFerryAuto", "digFerryCorrectedNoReadings", "digFerryCorrectedNoNote", "carsReadyAssignTitle",
    "carsReadyAssignBody", "carsEtaTitleClash", "carsEtaTitle", "carsEtaBodyLate", "carsEtaBodyOnTime", "carsUpdatedItem",
    "carsAssignChangedVehicle", "carsAssignChangedDriver", "carsAssignChangedDriverGeneric", "carsAssignChangedSchedule", "carsCancelTitleRequester", "carsCancelTitleAdmin",
    "carsCancelBodyRequester", "carsCancelBodyAdmin", "carsAdminCloseTitle", "carsAdminCloseBody", "tripAutoCompletedBody", "tripEscalatedTitle",
    "tripEscalatedBody", "tripEscalatedNoteReminded", "tripEscalatedNoteNoTelegram", "tripStartPassedBodyPending", "tripStartPassedBodyApproved", "tripExpiredAdminBodyAssigned",
    "tripExpiredAdminBodyNoCar", "ferryStallTitle", "ferryStallBody", "ferryStallPhotoMissing", "ferryStallNoPhoto", "announcementFallbackTitle",
    "procPricingTitle", "procItApprovedTitle", "procItReturnedTitle", "procItApprovedBody", "procCategoryCorrectedItem", "poCreatedTitle",
    "poApprovedTitle", "poCreatedBody", "poApprovedBody", "poGoodsBodyCollect", "poGoodsBodyService", "poRequestCompleteBody",
    "invCancelDefaultBody", "invNotFulfilledDefaultBody", "invReorderTitle", "invReorderBody", "invReorderItem", "wfRejectedInternalBody",
    "wfReturnedDefaultBody", "wfApproverSubmittedTitle", "wfApproverSubmittedBody", "wfApproverNextTitle", "wfApproverNextBody", "wfApproverEscalatedTitle",
    "wfApproverEscalatedBody", "wfApproverUrgentTitle", "wfApproverUrgentBody", "fleetExpiryDriverTitle", "fleetExpiryDocTitle", "fleetExpiryBody",
    "fleetExpiryWhenExpired", "fleetExpiryWhenToday", "fleetExpiryWhenInDays", "licenseExpiredTitle", "licenseExpiringTitle", "licenseExpiredBody",
    "licenseExpiringBody", "clamavStaleTitle", "clamavStaleBody", "clamavStaleAgeMore", "clamavStaleAgeHours", "clamavUnavailableTitle",
    "clamavUnavailableBody", "clamavUnreachable",     "tgMirrorAlertTitle", "tgMirrorAlertBody",
  ],
  "Conditional notification & digest parts": [
    "carAssignedDriverNote", "carAssignedSharedNote", "carAssignedLiveShareNote", "carAssignedSpecialNote", "carTimeChangeNote", "carsReadyPickupNote", "carsReadyWhen", "carsReadyPax", "carsReadyTypeNote", "carsEtaReporterUser", "carsEtaReporterDriver", "carsEtaVehicle", "carsEtaClashNote", "carsUpdatedFieldDestination", "carsUpdatedFieldPurpose", "carsUpdatedFieldPassengers", "carsUpdatedFieldDriver", "carsUpdatedFieldInstructions", "carsUpdatedYes", "carsUpdatedNoSelfDrive", "carManualCloseEstimated", "carsCloseKm", "carsCloseDistance", "tripStartingSoonToday", "tripStartingSoonTomorrow", "tripStartingSoonDriverNote", "tripOverdueNoteNudged", "tripOverdueNoteStopped", "tripOverdueNoteNoTelegram", "tripOdometerMissingDriverNote", "tripOdometerMissingJoin", "tripOdometerMissingReady", "tripOdometerMissingBack", "announcementDefaultLabel", "announcementCodePart", "announcementUnackedSeparator", "announcementUnackedMore", "invShortageItem", "invLowStockReservedNote", "invReorderReservedNote", "invReorderFallbackLevel", "invReorderCostNote", "invReorderItemWordOne", "invReorderItemWordMany", "supplyDayPlural", "wfUrgentNextNotified", "wfUrgentLastApprover", "wfApproverRoleFallback", "procPricingItem", "procPricingListSeparator", "poRequestCompleteAssets", "poListNone", "poDocFallback", "fleetAbsenceFullDay", "fleetAbsenceHalfDay", "fleetAbsenceMorning", "fleetAbsenceEvening", "fleetAbsenceReasonNote", "fleetAbsenceClashNote", "licenseDayPlural", "clamavMetaVersion", "clamavMetaDefinitions", "clamavMetaDate", "clamavMetaSeparator", "clamavStalePartsSuffix", "meetRoomLocationNote", "meetRoomCardLocation", "meetTimeChangeNote", "meetDriverPhoneNote", "tgJoinWhoSeparator", "tgJoinUsername", "fallbackDriver", "fallbackVehicle", "fallbackDriverLower", "fallbackVehicleLower", "fallbackRequester", "fallbackCar", "fallbackNoDriver", "fallbackVehicleWord", "fallbackUnknown", "fallbackDash", "digWeeklySummary", "digWeeklyPerKm", "digWeeklyLitres", "digWeeklyPartKm", "digWeeklyPartFuel", "digWeeklyPartLitres", "digWeeklyPartPerKm", "digWeeklyFlag", "digShiftEtaSuffix", "digShiftDriverSuffix", "digShiftReasonFallback", "digFerryOutFor", "digFerryCorrectedReadings", "digFerryTripOne", "digFerryTripMany", "digFerryTop",
  ],
};
async function main() {
  const NEW_CONDITIONAL_KEYS: string[] = NEW_EDITABLE_KEY_GROUPS["Conditional notification & digest parts"];
  await test('defaults: askReadyHead fills {docNumber} byte-identically', () => {
    const t = fillTemplate(DEFAULT_DRIVER_TEMPLATES.askReadyHead, { docNumber: 'CAR-202612-0036' });
    assert.strictEqual(t, EXPECTED_ASK_READY);
  });

  await test('defaults: Ready wording says requester is not notified until odometer is accepted', () => {
    assert.match(DEFAULT_DRIVER_TEMPLATES.askReadyHead, /Requester ဆီကို Ready မပို့သေးပါ။/);
    assert.match(DEFAULT_DRIVER_TEMPLATES.gateReadyToast, /Requester ဆီကို Ready မပို့သေးပါ။/);
    assert.match(DEFAULT_DRIVER_TEMPLATES.recordSuccessReady, /Requester ဆီကို Ready ပို့လိုက်ပါပြီ။/);
  });

  await test('defaults: recordSuccessBack matches CAR-202612-0036 wording', () => {
    const t = fillTemplate(DEFAULT_DRIVER_TEMPLATES.recordSuccessBack, { km: '342,429' });
    assert.strictEqual(t, EXPECTED_RECORD_BACK);
  });

  await test('custom template fills placeholders, unknown stays visible', () => {
    const t = fillTemplate('PROBE {docNumber} {km} {bogus}', { docNumber: 'X', km: '1' });
    assert.strictEqual(t, 'PROBE X 1 {bogus}');
  });

  await test('normalize: blank/missing fields fall back to defaults', () => {
    const n = normalizeDriverTemplates({ askReadyHead: '   ', ferryNoCars: '' });
    assert.strictEqual(n.askReadyHead, DEFAULT_DRIVER_TEMPLATES.askReadyHead);
    assert.strictEqual(n.ferryNoCars, DEFAULT_DRIVER_TEMPLATES.ferryNoCars);
    assert.strictEqual(n.recordSuccessBack, DEFAULT_DRIVER_TEMPLATES.recordSuccessBack);
  });

  await test('normalize: a real override wins, others stay default', () => {
    const n = normalizeDriverTemplates({ ferryNoCars: 'CUSTOM-NOCARS' });
    assert.strictEqual(n.ferryNoCars, 'CUSTOM-NOCARS');
    assert.strictEqual(n.ferryAskPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto);
  });

  await test('config service persists + merges driverTemplates (mock store)', async () => {
    const store = new Map<string, string>();
    const audits: any[] = [];
    const prisma: any = {
      systemSetting: {
        findMany: async () => [...store.entries()].map(([key, value]) => ({ key, value })),
        findUnique: async ({ where }: any) => (store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null),
        upsert: async ({ where, create, update }: any) => {
          const v = update?.value ?? create?.value;
          store.set(where.key, v);
          return { key: where.key, value: v };
        },
      },
    };
    const audit: any = { log: async (e: any) => audits.push(e) };
    const telegram: any = { invalidateConfig: () => undefined };
    const svc = new TelegramConfigService(prisma, audit, telegram);

    const before = await svc.getConfig();
    assert.strictEqual(before.driverTemplates.ferryNoCars, DEFAULT_DRIVER_TEMPLATES.ferryNoCars);

    await svc.setConfig({ enabled: true, driverTemplates: { ferryNoCars: 'CUSTOM-NOCARS', askReadyHead: 'CUSTOM-READY {docNumber}' } } as any, 'sysadmin-1');
    const after = await svc.getConfig();
    assert.strictEqual(after.driverTemplates.ferryNoCars, 'CUSTOM-NOCARS');
    assert.strictEqual(after.driverTemplates.askReadyHead, 'CUSTOM-READY {docNumber}');
    assert.strictEqual(after.driverTemplates.ferryAskPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto);
    assert.ok(store.has('telegram.driver.templates'), 'row persisted');
    const auditRow = audits.find((a) => a.action === 'TELEGRAM_CONFIG_UPDATED');
    assert.ok(auditRow, 'audit written');
    assert.strictEqual(auditRow.newValue.driverTemplates.ferryNoCars, 'CUSTOM-NOCARS');
  });

  await test('defaults: ferry rejected-kilo reminder fills {vehicleNo}/{km}/{reason} byte-identically', () => {
    const t = fillTemplate(DEFAULT_DRIVER_TEMPLATES.ferryRejectedOdoNudge, { vehicleNo: 'CAR-1234', km: '950', reason: 'bad number' });
    const expected = [
      '⏳ <b>သတိပေးချက် — CAR-1234</b>',
      'သင့် odometer ဂဏန်း 950 ကို လက်မခံရပါ — bad number။',
      'ဒါကြောင့် ဖယ်ရီ ခရီးစဉ်ရဲ့ ဂဏန်း မမှတ်ရသေးပါ။',
      '',
      'မှန်သော ဂဏန်းကို ဒီ chat ထဲ ရိုက်ထည့်ပါ (ဓာတ်ပုံ ထပ်ပို့ရန် မလို)။',
      '(မလုပ်တော့ရင် /cancel — Administration က ဆက်လုပ်နိုင်ပါတယ်)',
    ].join('\n');
    assert.strictEqual(t, expected);
  });

  await test('ferry return prompts name the vehicle and do not repeat the return head', () => {
    assert.strictEqual(
      fillTemplate(DEFAULT_DRIVER_TEMPLATES.ferryAskReturnPhoto, { vehicleNo: 'YGN-1234' }),
      '📷 YGN-1234 ရဲ့ End Odometer ဓာတ်ပုံ/ဂဏန်း ပို့ပါ',
    );
    assert.strictEqual(
      fillTemplate(DEFAULT_DRIVER_TEMPLATES.ferryAskReturnNumber, { vehicleNo: 'YGN-1234' }),
      '🔢 YGN-1234 ရဲ့ End Odometer ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · /cancel ဖြင့် ပယ်ဖျက်ပါ',
    );
    const n = normalizeDriverTemplates({ ferryAskReturnPhoto: '  ', ferryAskReturnNumber: 'CUSTOM {vehicleNo}' });
    assert.strictEqual(n.ferryAskReturnPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskReturnPhoto);
    assert.strictEqual(n.ferryAskReturnNumber, 'CUSTOM {vehicleNo}');
  });

  await test('legacy saved ferry return photo prompt upgrades to the vehicle-specific default', () => {
    const oldPhoto = '🏁 ရုံးပြန်ရောက် — odometer ဓာတ်ပုံကို ပို့ပါ';
    const n = normalizeDriverTemplates({ ferryAskReturnPhoto: oldPhoto });
    assert.strictEqual(n.ferryAskReturnPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskReturnPhoto);
    assert.strictEqual(n.ferryAskReturnNumber, DEFAULT_DRIVER_TEMPLATES.ferryAskReturnNumber);
    assert.strictEqual(mergeLegacyRefusal({ ferryAskReturnPhoto: oldPhoto }, null).ferryAskReturnPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskReturnPhoto);
    const custom = normalizeDriverTemplates({ ferryAskReturnPhoto: 'CUSTOM {vehicleNo}' });
    assert.strictEqual(custom.ferryAskReturnPhoto, 'CUSTOM {vehicleNo}');
    assert.strictEqual(custom.ferryAskReturnNumber, DEFAULT_DRIVER_TEMPLATES.ferryAskReturnNumber);
  });

  await test('defaults: ferry start asks photo + number, and tells the saved number before asking a new photo', () => {
    assert.strictEqual(
      fillTemplate(DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto, { vehicleNo: 'YGN-1234' }),
      'Vehicle YGN-1234 ကို ရွေးလိုက်ပါပြီ။ Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ',
    );
    assert.strictEqual(
      fillTemplate(DEFAULT_DRIVER_TEMPLATES.ferryNumberSavedAskPhoto, { km: '341,945' }),
      'ဂဏန်း 341,945 မှတ်ပြီးပါပြီ — ဓာတ်ပုံအသစ် ရိုက်ပြီး ပို့ပါ',
    );
    const n = normalizeDriverTemplates({ ferryNumberSavedAskPhoto: '  ', ferryAskPhoto: '📷 မထွက်ခွာမီ odometer ဓာတ်ပုံကို ပို့ပါ' });
    assert.strictEqual(n.ferryNumberSavedAskPhoto, DEFAULT_DRIVER_TEMPLATES.ferryNumberSavedAskPhoto);
    assert.strictEqual(n.ferryAskPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto, 'old saved default wording upgrades');
    const n2 = normalizeDriverTemplates({ ferryAskPhoto: 'Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ' });
    assert.strictEqual(n2.ferryAskPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto, 'previous default wording upgrades');
    assert.strictEqual(normalizeDriverTemplates({ ferryNumberSavedAskPhoto: 'CUSTOM {km}' }).ferryNumberSavedAskPhoto, 'CUSTOM {km}');
  });

  await test('defaults: ferry return done names the vehicle and a same-photo return photo asks for a new photo', () => {
    assert.strictEqual(
      fillTemplate(DEFAULT_DRIVER_TEMPLATES.ferryReturnDone, { vehicleNo: 'YGN-1234', from: '341,945', to: '341,950', kmPart: ' (5 km)', timePart: '' }),
      '✅ Vehicle YGN-1234 အတွက် Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — YGN-1234 <b>Start</b> <b>341,945</b> → <b>End</b> <b>341,950</b> km (5 km)',
    );
    const n = normalizeDriverTemplates({ ferryReturnDone: '✅ ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} {from} → {to} km{kmPart}{timePart}' });
    assert.strictEqual(n.ferryReturnDone, DEFAULT_DRIVER_TEMPLATES.ferryReturnDone, 'previous default wording upgrades');
    const nOld = normalizeDriverTemplates({ ferryReturnDone: '✅ Vehicle {vehicleNo} Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} {from} → {to} km{kmPart}{timePart}' });
    assert.strictEqual(nOld.ferryReturnDone, DEFAULT_DRIVER_TEMPLATES.ferryReturnDone, 'saved pre-bold default wording upgrades');
    assert.strictEqual(normalizeDriverTemplates({ ferryReturnDone: 'CUSTOM {vehicleNo}' }).ferryReturnDone, 'CUSTOM {vehicleNo}');
    assert.ok(DEFAULT_DRIVER_TEMPLATES.ferryReturnPhotoSamePhoto.includes('အရင်ပုံ') && DEFAULT_DRIVER_TEMPLATES.ferryReturnPhotoSamePhoto.includes('ဓာတ်ပုံအသစ်'), 'same-photo suffix names the earlier photo and asks for a new photo');
    assert.ok(/ဓာတ်ပုံအသစ်/.test(DEFAULT_DRIVER_TEMPLATES.ferryReturnPhotoMissing), 'missing-photo suffix asks for a new photo');
    const n2 = normalizeDriverTemplates({ ferryReturnPhotoMissing: '(ပြန်ရောက် odometer ဓာတ်ပုံ မရှိပါ — Administration က နောက်မှ တောင်းနိုင်ပါသည်)' });
    assert.strictEqual(n2.ferryReturnPhotoMissing, DEFAULT_DRIVER_TEMPLATES.ferryReturnPhotoMissing, 'old missing-photo wording upgrades');
    assert.strictEqual(normalizeDriverTemplates({ ferryReturnPhotoMissing: 'CUSTOM' }).ferryReturnPhotoMissing, 'CUSTOM');
    const legacySame = '⚠️ {stage} — ပို့လိုက်သော ဓာတ်ပုံသည် အခြားတစ်ဖက် odometer အတွက် အသုံးပြုထားသော ဓာတ်ပုံနှင့် တူနေပါသည်။\nစထွက်ချိန်ဖြစ်လျှင် odometer ဓာတ်ပုံအသစ် ပြန်ရိုက်ပို့ပါ။ ပြန်ရောက်ချိန်ဖြစ်လျှင် မှန်သော ပြန်ရောက် odometer ဂဏန်းကို ရိုက်ထည့်ပါ — ဂဏန်းဖြင့် ခရီးစဉ်ကို ပိတ်နိုင်ပြီး ဓာတ်ပုံကို Administration က နောက်မှ စစ်ဆေးပါမည်။';
    assert.strictEqual(normalizeDriverTemplates({ rejectSamePhotoFerry: legacySame }).rejectSamePhotoFerry, DEFAULT_DRIVER_TEMPLATES.rejectSamePhotoFerry, 'old same-photo ferry wording upgrades');
    const prodOldSame = '⚠️ {stage} — ပို့လိုက်တဲ့ ဓာတ်ပုံက အခြားတစ်ဖက်က ဖတ်ထားတဲ့ ပုံနှင့် တူနေပါတယ်\nစထွက်ချိန် (Start) ဆိုရင် ပုံအသစ် ပြန်ရိုက်ပို့ပါ။ ပြန်ရောက်ချိန် (End) ဆိုရင် ဂဏန်းကို ရိုက်ထည့်ပါ — ဂဏန်းနဲ့တင် ပိတ်လိုက်ပါမယ်၊ ပုံကို Administration က နောက်မှ စစ်ပါမယ်။\n({reason})';
    assert.strictEqual(normalizeDriverTemplates({ rejectSamePhotoFerry: prodOldSame }).rejectSamePhotoFerry, DEFAULT_DRIVER_TEMPLATES.rejectSamePhotoFerry, 'old production saved same-photo ferry wording upgrades');
    assert.strictEqual(normalizeDriverTemplates({ rejectSamePhotoFerry: 'CUSTOM {stage}' }).rejectSamePhotoFerry, 'CUSTOM {stage}');
  });

  await test('normalize: ferryRejectedOdoNudge override wins, blank falls back', () => {
    assert.strictEqual(normalizeDriverTemplates({ ferryRejectedOdoNudge: 'CUSTOM-NUDGE' }).ferryRejectedOdoNudge, 'CUSTOM-NUDGE');
    assert.strictEqual(normalizeDriverTemplates({ ferryRejectedOdoNudge: '   ' }).ferryRejectedOdoNudge, DEFAULT_DRIVER_TEMPLATES.ferryRejectedOdoNudge);
    assert.strictEqual(normalizeDriverTemplates({}).ferryRejectedOdoNudge, DEFAULT_DRIVER_TEMPLATES.ferryRejectedOdoNudge);
  });

  await test('config service persists ferryRejectedOdoNudge', async () => {
    const store = new Map<string, string>();
    const audits: any[] = [];
    const prisma: any = {
      systemSetting: {
        findMany: async () => [...store.entries()].map(([key, value]) => ({ key, value })),
        findUnique: async ({ where }: any) => (store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null),
        upsert: async ({ where, create, update }: any) => {
          const v = update?.value ?? create?.value;
          store.set(where.key, v);
          return { key: where.key, value: v };
        },
      },
    };
    const audit: any = { log: async (e: any) => audits.push(e) };
    const telegram: any = { invalidateConfig: () => undefined };
    const svc = new TelegramConfigService(prisma, audit, telegram);
    await svc.setConfig({ enabled: true, driverTemplates: { ferryRejectedOdoNudge: 'CUSTOM-FERRY-NUDGE {km}' } } as any, 'sysadmin-1');
    const after = await svc.getConfig();
    assert.strictEqual(after.driverTemplates.ferryRejectedOdoNudge, 'CUSTOM-FERRY-NUDGE {km}');
    assert.strictEqual(after.driverTemplates.ferryNoCars, DEFAULT_DRIVER_TEMPLATES.ferryNoCars);
  });

  await test('defaults: button labels and ETA texts are byte-identical to the old hard-coded words', () => {
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.btnNoted, '✓ Noted');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.btnReady, '🚦 Ready');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.btnBackAtOffice, '🏁 Back at Office');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.btnLate, '⏰ နောက်ကျ');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.btnRequesterArrived, '✅ Requester ရောက်ပြီ');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.btnRequesterArrivedDone, '✅ Requester ရောက်ပြီ · {time}');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.btnBothTrips, '🏁 Back at Office — BOTH trips');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.etaMinutes30, '+30 မိနစ်');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.etaMinutes60, '+1 နာရီ');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.etaMinutes180, '+3 နာရီ');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.etaCustomButton, '✏️ အချိန်ကိုယ်တိုင်ရေး');
    assert.strictEqual(fillTemplate(DEFAULT_DRIVER_TEMPLATES.btnRequesterArrivedDone, { time: '14:30' }), '✅ Requester ရောက်ပြီ · 14:30');
  });

  await test('normalize: button/ETA override wins, blank falls back', () => {
    assert.strictEqual(normalizeDriverTemplates({ btnLate: 'CUSTOM-LATE' }).btnLate, 'CUSTOM-LATE');
    assert.strictEqual(normalizeDriverTemplates({ etaMinutes60: '   ' }).etaMinutes60, DEFAULT_DRIVER_TEMPLATES.etaMinutes60);
    assert.strictEqual(normalizeDriverTemplates({}).btnBothTrips, DEFAULT_DRIVER_TEMPLATES.btnBothTrips);
  });

  await test('defaults: legStartCaption/legEndCaption fill {km}/{docNumber}/{vehicleNo}/{time}', () => {
    const start = fillTemplate(DEFAULT_DRIVER_TEMPLATES.legStartCaption, { km: '341,860', docNumber: 'CAR-202612-0036', vehicleNo: 'YGN-1234', time: '13:15' });
    assert.strictEqual(start, '🟢 Start Odometer — 341,860 km\n🚗 CAR-202612-0036 · YGN-1234\n🕒 13:15');
    const end = fillTemplate(DEFAULT_DRIVER_TEMPLATES.legEndCaption, { km: '342,010', docNumber: 'CAR-202612-0036', vehicleNo: 'YGN-1234', time: '16:40' });
    assert.strictEqual(end, '🔴 End Odometer — 342,010 km\n🚗 CAR-202612-0036 · YGN-1234\n🕒 16:40');
  });

  await test('normalize/strip: leg captions override wins, blank falls back, default is stripped', () => {
    assert.strictEqual(normalizeDriverTemplates({ legStartCaption: 'CUSTOM-START {km}', legEndCaption: 'CUSTOM-END {km}' }).legStartCaption, 'CUSTOM-START {km}');
    assert.strictEqual(normalizeDriverTemplates({ legStartCaption: 'CUSTOM-START {km}', legEndCaption: 'CUSTOM-END {km}' }).legEndCaption, 'CUSTOM-END {km}');
    assert.strictEqual(normalizeDriverTemplates({ legStartCaption: '   ' }).legStartCaption, DEFAULT_DRIVER_TEMPLATES.legStartCaption);
    assert.strictEqual(normalizeDriverTemplates({}).legEndCaption, DEFAULT_DRIVER_TEMPLATES.legEndCaption);
    const stripped = stripDefaultDriverTemplates({ legStartCaption: 'CUSTOM-START {km}', legEndCaption: DEFAULT_DRIVER_TEMPLATES.legEndCaption } as any);
    assert.strictEqual(stripped.legStartCaption, 'CUSTOM-START {km}');
    assert.strictEqual('legEndCaption' in stripped, false, 'unchanged default caption is not persisted');
  });

  await test('wiring: legStartCaption/legEndCaption in DTO, Settings editor and finalizeLegCard', () => {
    const dir = path.join(__dirname, '..', 'src');
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const dto = fs.readFileSync(path.join(dir, 'settings', 'settings.controller.ts'), 'utf8');
    assert.ok(dto.includes('legStartCaption?:'), 'DTO exposes legStartCaption');
    assert.ok(dto.includes('legEndCaption?:'), 'DTO exposes legEndCaption');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    assert.ok(settings.includes('legStartCaption') && /Start Odometer final card caption/.test(settings), 'Settings editor shows legStartCaption');
    assert.ok(settings.includes('legEndCaption') && /End Odometer final card caption/.test(settings), 'Settings editor shows legEndCaption');
    const tg = fs.readFileSync(path.join(dir, 'telegram', 'telegram.service.ts'), 'utf8');
    assert.ok(tg.includes('tpl.legStartCaption') && tg.includes('tpl.legEndCaption'), 'finalizeLegCard reads both captions from templates');
  });

  await test('defaults: error toasts, cancel banner, /msg ack and ferry cancel are byte-identical', () => {
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.toastNoPermission.replace('‌', ''), DEFAULT_DRIVER_TEMPLATES.toastNoPermission);
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.msgReceivedAck, '✓ မှတ်တမ်းတင်ပြီး');
    assert.strictEqual(DEFAULT_DRIVER_TEMPLATES.ferryCancelButton, '✖️ ပယ်ဖျက်');
    assert.strictEqual(fillTemplate(DEFAULT_DRIVER_TEMPLATES.cardCancelledBanner, { docNumber: 'CAR-202612-0036' }), '❌ <b>ပယ်ဖျက်လိုက်ပါပြီ — CAR-202612-0036</b>');
    assert.strictEqual(fillTemplate(DEFAULT_DRIVER_TEMPLATES.cardCancelledBy, { byWhom: 'Administration', commentPart: ' — test' }), '<i>Administration ပယ်ဖျက်လိုက်သည် — test</i>');
    assert.strictEqual(fillTemplate(DEFAULT_DRIVER_TEMPLATES.cardCancelledBy, { byWhom: 'Administration', commentPart: '' }), '<i>Administration ပယ်ဖျက်လိုက်သည်</i>');
  });

  await test('normalize: error toast override wins, blank falls back', () => {
    assert.strictEqual(normalizeDriverTemplates({ toastNoPermission: 'CUSTOM-DENIED' }).toastNoPermission, 'CUSTOM-DENIED');
    assert.strictEqual(normalizeDriverTemplates({ ferryCancelButton: '   ' }).ferryCancelButton, DEFAULT_DRIVER_TEMPLATES.ferryCancelButton);
    assert.strictEqual(normalizeDriverTemplates({}).msgReceivedAck, DEFAULT_DRIVER_TEMPLATES.msgReceivedAck);
  });

  await test('merge: current row wins, old row fills gaps, built-in fills the rest', () => {
    const merged = mergeLegacyRefusal(
      { rejectBelowDeparture: 'NEW {km}', rejectGeneric: '   ' },
      { rejectBelowDeparture: 'OLD', rejectGeneric: 'OLD GEN', rejectBelowLastReturn: 'OLD RET' },
    );
    assert.strictEqual(merged.rejectBelowDeparture, 'NEW {km}');
    assert.strictEqual(merged.rejectBelowLastReturn, 'OLD RET');
    assert.strictEqual(merged.rejectGeneric, 'OLD GEN');
    assert.strictEqual(merged.askReadyHead, DEFAULT_DRIVER_TEMPLATES.askReadyHead);
    assert.deepStrictEqual(mergeLegacyRefusal(null, null), DEFAULT_DRIVER_TEMPLATES);
  });

  await test('source pins: both services resolve wording via the template loaders', () => {
    const dir = path.join(__dirname, '..', 'src');
    const tg = fs.readFileSync(path.join(dir, 'telegram', 'telegram.service.ts'), 'utf8');
    const ferry = fs.readFileSync(path.join(dir, 'cars', 'ferry-telegram.service.ts'), 'utf8');
    assert.ok(tg.includes('driverTemplates()'), 'telegram loader present');
    assert.ok(tg.includes('DRIVER_TEMPLATES_KEY'), 'telegram reads the settings key');
    assert.ok(tg.includes('mergeLegacyRefusal'), 'bot loader merges the old refusal row');
    assert.ok(tg.includes('ODO_REJECT_KEY'), 'bot loader reads the old refusal row');
    assert.ok(ferry.includes('DRIVER_TEMPLATES_KEY'), 'ferry reads the settings key');
    const reminders = fs.readFileSync(path.join(dir, 'cars', 'ferry-reminders.service.ts'), 'utf8');
    assert.ok(reminders.includes('DRIVER_TEMPLATES_KEY'), 'ferry reminders read the settings key');
    assert.ok(reminders.includes('ferryRejectedOdoNudge'), 'the refused-kilo nudge wording is template-driven');
    // the assignment card layout must NOT be template-driven (data shape, pinned by assign-e2e) —
    // only its two free-text sentences are (cardGuide/cardNotedPrompt, via driverTemplates()).
    assert.ok(tg.includes('buildAssignmentBody'), 'assignment body untouched');
    assert.ok(tg.includes('cardGuide'), 'card guide wording is template-driven');
    assert.ok(tg.includes('cardNotedPrompt'), 'card Noted prompt wording is template-driven');
    for (const k of ['btnNoted','btnReady','btnBackAtOffice','btnLate','btnRequesterArrived','btnRequesterArrivedDone','btnBothTrips','etaAskPrompt','etaMinutes30','etaMinutes60','etaMinutes180','etaCustomButton','etaCustomPrompt','etaChooseToast','etaTypeTimeToast']) {
      assert.ok(tg.includes(k), 'button/ETA wording ' + k + ' readable in telegram.service');
    }
    assert.ok(tg.includes('assignmentKeyboard(a, a.id, { sharedTripId: cr.sharedTripId ?? null }, await this.driverTemplates())'), 'keyboard caller passes templates');
    assert.ok(!tg.includes("'✓ Noted'"), 'no hard-coded Noted label left');
    assert.ok(!tg.includes("'⏰ နောက်ကျ'"), 'no hard-coded Late label left');
    for (const k of ['toastAssignmentNotFound','toastNoPermission','toastInvalidRequest','toastTripFinished','toastDelayBadRequest','toastNotRequester','toastTripFinishedDelay','toastTripFinishedEta','cardCancelledBanner','cardCancelledBy','cardCancelledButtonsDead','msgReceivedAck']) {
      assert.ok(tg.includes(k), 'error/cancel wording ' + k + ' readable in telegram.service');
    }
    assert.ok(ferry.includes('ferryCancelButton'), 'ferry cancel button is template-driven');
    assert.ok(!tg.includes("text: '✓ မှတ်တမ်းတင်ပြီး'"), 'no hard-coded /msg ack left');
    // the CAR refusal wording moved here from the Telegram tab (rejectBelow*/rejectGeneric)
    for (const k of ['rejectBelowDeparture', 'rejectBelowLastReturn', 'rejectGeneric']) {
      assert.ok(tg.includes(k), 'refusal wording ' + k + ' readable in telegram.service');
    }
  });

  await test('remaining Telegram texts: admin /assign, service notices, meeting rooms and announcements are editable', () => {
    const keys = ['assignNoPerm','assignRequestNotFound','assignQueueItem','assignVehicleNoAvail','assignAssignedCard','etaSavedCard','tgTestMessage','tgUnlinkNotice','meetEndToast','openInAmsButton','announcementCardHeading','announcementAlbumCaption','announcementUnackedBody','driverCancelReason','carsCloseAdminNotice','ferryStartedBody','meetRoomCard','meetTimeChangedBody','meetInviteBody','meetUnassignedItem','meetItBody'];
    for (const k of keys) {
      assert.ok(typeof (DEFAULT_DRIVER_TEMPLATES as any)[k] === 'string' && (DEFAULT_DRIVER_TEMPLATES as any)[k].length > 0, 'default ' + k);
    }
    const dir = path.join(__dirname, '..', 'src');
    const cars = fs.readFileSync(path.join(dir, 'cars', 'telegram-car-actions.service.ts'), 'utf8');
    for (const k of ['assignNoPerm','assignRequestNotFound','assignWrongStatus','assignQueueItem','assignHeldNote','assignPickDriverLine','assignAssignedCard','assignFailedCard','etaSavedToast','etaSavedCard','approvalBtnOpen']) {
      assert.ok(cars.includes(k), 'car actions uses ' + k);
    }
    assert.ok(!cars.includes('You need the car-assignment permission'), 'no hard-coded /assign permission text');
    const tg = fs.readFileSync(path.join(dir, 'telegram', 'telegram.service.ts'), 'utf8');
    for (const k of ['tgTestMessage','tgJoinRequestTitle','tgUnlinkNotice','meetEndToast','meetEndNoPermission','announcementCardHeading','announcementAckButton','openInAmsButton','driverCancelReason','driverTimeChangeNote']) {
      assert.ok(tg.includes(k), 'telegram service uses ' + k);
    }
    const meeting = fs.readFileSync(path.join(dir, 'meeting-rooms', 'meeting-rooms.service.ts'), 'utf8');
    for (const k of ['meetRoomCard','meetEndMeetingButton','meetAssignedTitleChanged','meetTimeChangedBody','meetCompletedBody','meetUnassignedItem','meetCancelledByAdminTitle','meetItBody','meetApprovedBody','meetInviteBody']) {
      assert.ok(meeting.includes(k), 'meeting service uses ' + k);
    }
    assert.ok(!meeting.includes('<b>📅 Meeting room assigned — '), 'no hard-coded room card');
    const ann = fs.readFileSync(path.join(dir, 'announcements', 'announcements.service.ts'), 'utf8');
    for (const k of ['announcementAlbumCaption','announcementUnackedTitle','announcementUnackedBody']) assert.ok(ann.includes(k), 'announcements uses ' + k);
    const carsSvc = fs.readFileSync(path.join(dir, 'cars', 'cars.service.ts'), 'utf8');
    assert.ok(carsSvc.includes('carsCloseAdminNotice'), 'cars service uses close notice template');
    const ferry = fs.readFileSync(path.join(dir, 'cars', 'ferry-telegram.service.ts'), 'utf8');
    assert.ok(ferry.includes('ferryStartedTitle') && ferry.includes('ferryStartedBody'), 'ferry started notice editable');
    const dto = fs.readFileSync(path.join(dir, 'settings', 'settings.controller.ts'), 'utf8');
    for (const k of ['assignNoPerm','etaSavedCard','tgTestMessage','meetRoomCard','announcementAlbumCaption']) assert.ok(dto.includes(k + '?:'), 'DTO field ' + k);
  });

  await test('semantic keys replace auto-generated Ntf keys and legacy aliases still load/save', () => {
    const t: any = DEFAULT_DRIVER_TEMPLATES;
    assert.strictEqual(typeof t.carAdminEditedTitle, 'string');
    assert.strictEqual(typeof t.tripStartingSoonTitle, 'string');
    assert.strictEqual(typeof t.supplyApprovedTitle, 'string');
    assert.strictEqual(typeof t.workflowApprovedFinalTitle, 'string');
    assert.strictEqual(typeof t.poRequestCompleteTitle, 'string');
    const oldKey = 'carsNtf01T';
    assert.strictEqual(oldKey in t, false, 'no auto-named key in defaults');
    const n = normalizeDriverTemplates({ [oldKey]: 'LEGACY-CAR-TITLE' } as any);
    assert.strictEqual(n.carAdminEditedTitle, 'LEGACY-CAR-TITLE', 'normalize maps legacy key');
    const m = mergeLegacyRefusal({ [oldKey]: 'LEGACY-MERGED' } as any, null);
    assert.strictEqual(m.carAdminEditedTitle, 'LEGACY-MERGED', 'merge maps legacy key');
    const stripped = stripDefaultDriverTemplates({ [oldKey]: 'LEGACY-STRIPPED' } as any);
    assert.strictEqual(stripped.carAdminEditedTitle, 'LEGACY-STRIPPED', 'strip migrates legacy key');
    assert.strictEqual(oldKey in stripped, false, 'legacy key not written back');
    const dir = path.join(__dirname, '..', 'src');
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const dto = fs.readFileSync(path.join(dir, 'settings', 'settings.controller.ts'), 'utf8');
    assert.ok(dto.includes('carAdminEditedTitle?:'), 'DTO exposes semantic key');
    assert.ok(!/\b(?:cars|tripRem|inv|wf|proc|po|fleet|deleg|ann)Ntf\d+[TB]\b/.test(dto), 'no auto-named DTO fields');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    assert.ok(settings.includes('carAdminEditedTitle') && settings.includes('Cars: Admin edited request'), 'Settings shows semantic key and readable label');
    assert.ok(!/\b(?:cars|tripRem|inv|wf|proc|po|fleet|deleg|ann)Ntf\d+[TB]\b/.test(settings), 'no auto-named Settings fields');
  });

  await test('new editable notification and digest keys: defaults, overrides, blank fallback, strip and UI/DTO exposure', () => {
    const all = Object.entries(NEW_EDITABLE_KEY_GROUPS).flatMap(([sub, keys]) => {
      assert.ok(keys.length > 0, 'group non-empty: ' + sub);
      return keys;
    });
    assert.strictEqual(all.length, 309, 'new editable key count');
    assert.strictEqual(new Set(all).size, all.length, 'no duplicate keys');
    const defaults = DEFAULT_DRIVER_TEMPLATES as unknown as Record<string, string>;
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    const dto = fs.readFileSync(path.join(__dirname, '..', 'src', 'settings', 'settings.controller.ts'), 'utf8');
    const groupIdx = settings.indexOf("group: 'Notifications & digests'");
    assert.ok(groupIdx > settings.indexOf("group: 'Shared form bits'"), 'new Notifications & digests group is a top-level group after Shared form bits');
    for (const [sub, keys] of Object.entries(NEW_EDITABLE_KEY_GROUPS)) {
      const subIdx = Math.max(settings.indexOf('sub: "' + sub + '"', groupIdx), settings.indexOf("sub: '" + sub + "'", groupIdx));
      assert.ok(groupIdx >= 0 && subIdx > groupIdx, 'subgroup shown under Notifications & digests: ' + sub);
      for (const k of keys) {
        assert.strictEqual(typeof defaults[k], 'string', 'default exists: ' + k);
        assert.ok(defaults[k].trim().length > 0, 'default not blank: ' + k);
        const custom = 'OVERRIDE-' + k + '-{p1}';
        const over = normalizeDriverTemplates({ [k]: custom } as any) as any;
        assert.strictEqual(over[k], custom, 'override wins: ' + k);
        const blank = normalizeDriverTemplates({ [k]: '   ' } as any) as any;
        assert.strictEqual(blank[k], defaults[k], 'blank falls back: ' + k);
        const stripped = stripDefaultDriverTemplates({ [k]: custom } as any) as any;
        assert.strictEqual(stripped[k], custom, 'override kept: ' + k);
        const strippedDefault = stripDefaultDriverTemplates({ [k]: defaults[k] } as any) as any;
        assert.strictEqual(k in strippedDefault, false, 'default stripped: ' + k);
        assert.ok(dto.includes(k + '?:'), 'DTO field: ' + k);
        assert.ok(settings.includes('["' + k + '",') || settings.includes("['" + k + "',"), 'Settings field: ' + k);
      }
    }
  });

  await test('conditional notification and digest fragments are wired into the services', () => {
    const dir = path.join(__dirname, '..', 'src');
    const files = [
      'cars/cars.service.ts', 'cars/trip-reminders.service.ts', 'cars/ferry-reminders.service.ts',
      'announcements/announcements.service.ts', 'inventory/inventory.service.ts', 'workflow/workflow.service.ts',
      'procurement/procurement.service.ts', 'procurement/purchase-orders.service.ts', 'fleet/fleet.service.ts',
      'licenses/license-reminders.service.ts', 'settings/clamav-alerts.service.ts',
      'meeting-rooms/meeting-rooms.service.ts', 'telegram/telegram.service.ts',
    ];
    const src = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    for (const k of NEW_CONDITIONAL_KEYS) assert.ok(src.includes(k), 'service uses key: ' + k);
  });

  await test('Phase 6 requester reminder & Admin wait-cap templates: defaults, override, normalize, strip, DTO, Settings and service wiring', () => {
    const keys = [
      'requestT30Title', 'requestT30Body',
      'requesterOverdueTitle', 'requesterOverdueBody',
      'waitCapReachedText',
      'adminWaitCapTitle', 'adminWaitCapBody', 'adminWaitCapButton',
      'adminWaitReasonPrompt', 'adminWaitExtendedText',
    ];
    const defaults = DEFAULT_DRIVER_TEMPLATES as unknown as Record<string, string>;
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    const dto = fs.readFileSync(path.join(__dirname, '..', 'src', 'settings', 'settings.controller.ts'), 'utf8');
    const tg = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram', 'telegram.service.ts'), 'utf8');
    const reminders = fs.readFileSync(path.join(__dirname, '..', 'src', 'cars', 'trip-reminders.service.ts'), 'utf8');
    const groupIdx = settings.indexOf("group: 'Requester & trip notifications'");
    assert.ok(groupIdx >= 0, 'Requester & trip notifications group exists');
    for (const k of keys) {
      assert.strictEqual(typeof defaults[k], 'string', 'default exists: ' + k);
      assert.ok(defaults[k].trim().length > 0, 'default not blank: ' + k);
      const custom = 'P6-' + k + '-{doc}';
      const over = normalizeDriverTemplates({ [k]: custom } as any) as any;
      assert.strictEqual(over[k], custom, 'override wins: ' + k);
      const blank = normalizeDriverTemplates({ [k]: '   ' } as any) as any;
      assert.strictEqual(blank[k], defaults[k], 'blank falls back: ' + k);
      const stripped = stripDefaultDriverTemplates({ [k]: custom } as any) as any;
      assert.strictEqual(stripped[k], custom, 'override kept: ' + k);
      const strippedDefault = stripDefaultDriverTemplates({ [k]: defaults[k] } as any) as any;
      assert.strictEqual(k in strippedDefault, false, 'default stripped: ' + k);
      assert.ok(dto.includes(k + '?:'), 'DTO field: ' + k);
      const field = settings.indexOf("['" + k + "',");
      assert.ok(field > groupIdx, 'Settings field under Requester & trip notifications: ' + k);
    }
    for (const k of keys) {
      assert.ok(tg.includes('tpl.' + k), 'TelegramService reads ' + k);
      if (k.startsWith('requestT30') || k.startsWith('requesterOverdue')) {
        assert.ok(reminders.includes('ntpl.' + k), 'trip-reminders reads ' + k);
      }
    }
  });

  await test('Report Issue chat flow templates: defaults, normalize, strip, DTO, Settings and service wiring', () => {
    const expected: Record<string, string> = {
      btnReportIssue: '🔧 Report Issue',
      issueAskLocation: '🔧 ပြဿနာ တင်ပြရန် — ကားပျက်သွားသည့် နေရာကို ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip ဟု ရိုက်ပါ)။ ရပ်ရန် /cancel ကို ရိုက်ပါ။',
      issueAskPhoto: '📸 ဒက်ရှ်ဘုတ် သို့မဟုတ် ပျက်စီးသည့်နေရာ၏ ဓာတ်ပုံကို ပို့ပါ (သို့မဟုတ် ကျော်ရန် Skip ဟု ရိုက်ပါ)။',
      issueAskEndOdo: '🔢 ကား A ၏ ပြီးဆုံး odometer ဂဏန်းကို ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip)။',
      issueAskLocationFirst: 'နေရာကို အရင် စာသားဖြင့် ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip)။',
      issueAskEndOdoNumber: 'ပြီးဆုံး odometer ဂဏန်းကို (km) ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip)။',
      issuePhotoTooBig: '⚠️ ဓာတ်ပုံ ကြီးလွန်းပါသည် (အများဆုံး 5 MB) — ပိုသေးသော ဓာတ်ပုံ ပို့ပါ သို့မဟုတ် ကျော်ရန် Skip။',
      issuePhotoGetFailed: '⚠️ ဓာတ်ပုံကို ရယူ၍ မရပါ — ထပ်ပို့ပါ သို့မဟုတ် ကျော်ရန် Skip။',
      issueEndOdoNeedsPhoto: 'ပြီးဆုံး odometer အတွက် ဓာတ်ပုံ လိုအပ်ပါသည် — ဓာတ်ပုံမပါဘဲ တင်ပြရန် Skip ဟု ရိုက်ပါ၊ သို့မဟုတ် /cancel ပြီး ပြဿနာ တင်ပြရန် ကို ပြန်နှိပ်ကာ ဓာတ်ပုံပို့ပါ။',
      issueEndOdoInvalid: 'ကား A ၏ ပြီးဆုံး odometer ဂဏန်းကို ကိန်းပြည့် ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip)။',
      issueReported: '✅ ပြဿနာ တင်ပြပြီးပါပြီ — Administration မှ အစားထိုးကားကို စီစဉ်ပေးမည်ကို စောင့်ပါ။',
      issueReportFailed: 'ပြဿနာ တင်ပြ၍ မရပါ — ခဏနေမှ ပြန်ကြိုးစားပါ သို့မဟုတ် Administration ကို အကြောင်းကြားပါ',
      issueCancelled: 'ပြဿနာ တင်ပြမှုကို ပယ်ဖျက်ပြီးပါပြီ။',
      issueStartToast: 'နေရာကို ရိုက်ထည့်ပါ…',
    };
    const feBase = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feBase, 'pages', 'Settings.tsx'), 'utf8');
    const dto = fs.readFileSync(path.join(__dirname, '..', 'src', 'settings', 'settings.controller.ts'), 'utf8');
    const tg = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram', 'telegram.service.ts'), 'utf8');
    for (const [k, text] of Object.entries(expected)) {
      assert.strictEqual((DEFAULT_DRIVER_TEMPLATES as any)[k], text, 'default exact: ' + k);
      assert.strictEqual((normalizeDriverTemplates({ [k]: '   ' } as any) as any)[k], text, 'blank falls back: ' + k);
      assert.strictEqual((normalizeDriverTemplates({ [k]: 'OVERRIDE-' + k } as any) as any)[k], 'OVERRIDE-' + k, 'override wins: ' + k);
      assert.strictEqual(k in (stripDefaultDriverTemplates({ [k]: text } as any) as any), false, 'default stripped: ' + k);
      assert.ok(dto.includes(k + '?:'), 'DTO field: ' + k);
      assert.ok(settings.includes("['" + k + "',"), 'Settings field: ' + k);
      assert.ok(tg.includes(k), 'telegram service uses: ' + k);
    }
    for (const hardcoded of [
      "text: '🔧 Report Issue'",
      'send the location where the car broke down',
      'Send a photo of the dashboard or breakdown',
      'Send the car A end odometer reading',
      'Send the location first (text)',
      'Send the end odometer number (km)',
      'Photo too large (max 5 MB)',
      'Could not get the photo',
      'A photo is needed for the end odometer',
      'Enter the car A end odometer as whole kilometres',
      'Issue reported — waiting for Administration',
      'Could not report issue',
      'Report Issue cancelled.',
      'Send the location…',
    ]) {
      assert.ok(!tg.includes(hardcoded), 'no hard-coded Report Issue prompt left: ' + hardcoded);
    }
  });

  await test('Phase 5/6 issue, replacement, INCOMPLETE & wait-extend/clash templates: defaults, normalize, strip, DTO, Settings and service wiring', () => {
    const expected: Record<string, string> = {
      carIssueRequesterTitle: 'Issue reported — {doc}',
      carIssueRequesterBody: 'Your trip is paused while Administration arranges a replacement car. Reason: {reason}{details}',
      carIssueAdminTitle: 'Driver reported issue — {doc}',
      carIssueAdminBody: '{reason}{details}',
      carIssueLocationPart: ' · Location: {location}',
      carIssueEndOdoPart: ' · End odometer: {km} km',
      carReplacementAssignedTitle: 'Replacement car assigned — {doc}',
      carReplacementAssignedBody: '{vehicle} ({model}) is the replacement{driverNote}. {oldVehicle} is under maintenance ({code}). A new trip card starts from Noted → Ready → Depart.',
      carReplacementDriverNote: ' with driver {driver}',
      carRequestIncompleteTitle: 'Request marked INCOMPLETE — {doc}',
      carRequestIncompleteBody: 'No replacement car was available. Reason: {reason}',
      adminWaitExtendedBody: '{reason} (until {until}).',
      etaClashAdminBody: 'Requester asked to extend until {eta}, but it clashes with ({doc}). Administration must confirm (POST requester-eta/confirm-clash) with a reason.',
    };
    const feBase = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feBase, 'pages', 'Settings.tsx'), 'utf8');
    const dto = fs.readFileSync(path.join(__dirname, '..', 'src', 'settings', 'settings.controller.ts'), 'utf8');
    const tg = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram', 'telegram.service.ts'), 'utf8');
    const cars = fs.readFileSync(path.join(__dirname, '..', 'src', 'cars', 'cars.service.ts'), 'utf8');
    for (const [k, text] of Object.entries(expected)) {
      assert.strictEqual((DEFAULT_DRIVER_TEMPLATES as any)[k], text, 'default exact: ' + k);
      assert.strictEqual((normalizeDriverTemplates({ [k]: '   ' } as any) as any)[k], text, 'blank falls back: ' + k);
      assert.strictEqual((normalizeDriverTemplates({ [k]: 'OVERRIDE-' + k } as any) as any)[k], 'OVERRIDE-' + k, 'override wins: ' + k);
      assert.strictEqual(k in (stripDefaultDriverTemplates({ [k]: text } as any) as any), false, 'default stripped: ' + k);
      assert.ok(dto.includes(k + '?:'), 'DTO field: ' + k);
      assert.ok(settings.includes("['" + k + "',"), 'Settings field: ' + k);
      assert.ok(tg.includes(k) || cars.includes(k), 'service uses: ' + k);
    }
    for (const k of ['carIssueRequesterTitle', 'carIssueRequesterBody', 'carIssueAdminTitle', 'carIssueAdminBody', 'carIssueLocationPart', 'carIssueEndOdoPart', 'carReplacementAssignedTitle', 'carReplacementAssignedBody', 'carReplacementDriverNote', 'carRequestIncompleteTitle', 'carRequestIncompleteBody']) {
      assert.ok(cars.includes('issueTpl.' + k) || cars.includes('replTpl.' + k) || cars.includes('incompleteTpl.' + k), 'cars service reads ' + k);
    }
    for (const k of ['adminWaitExtendedBody', 'etaClashAdminBody']) {
      assert.ok(tg.includes('.' + k), 'telegram service reads ' + k);
    }
    assert.strictEqual(fillTemplate(expected.carIssueRequesterBody, { reason: 'Flat tyre', details: ' · Location: Hledan' }), 'Your trip is paused while Administration arranges a replacement car. Reason: Flat tyre · Location: Hledan');
    assert.strictEqual(fillTemplate(expected.carReplacementAssignedBody, { vehicle: 'YGN-1234', model: 'Toyota', driverNote: ' with driver U Aung', oldVehicle: 'YGN-5678', code: 'MNT-1' }), 'YGN-1234 (Toyota) is the replacement with driver U Aung. YGN-5678 is under maintenance (MNT-1). A new trip card starts from Noted → Ready → Depart.');
    assert.ok(tg.includes("text: 'Issue handler not ready'"), 'handler-not-ready guard stays a hard-coded internal toast like ETA/Odometer');
    assert.ok(!tg.includes('Requester asked to extend until ${fmtTime(eta)}, but it clashes with'), 'no hard-coded ETA clash notice left');
    assert.ok(!tg.includes('${note} (until ${fmtTime(until)}).'), 'no hard-coded wait-extended bell body left');
    for (const hardcoded of [
      'Issue reported — ${request.docNumber}',
      'Your trip is paused while Administration arranges a replacement car',
      'Driver reported issue — ${request.docNumber}',
      'Replacement car assigned — ${request.docNumber}',
      'Request marked INCOMPLETE — ${request.docNumber}',
      'No replacement car was available. Reason:',
      ' · Location: ${location}',
      ' · End odometer: ${km} km',
    ]) {
      assert.ok(!cars.includes(hardcoded), 'no hard-coded cars notice left: ' + hardcoded);
    }
  });

  console.log(`\ntelegram-driver-messages-templates: ${passed} passed`);
  if (process.exitCode) throw new Error('failures above');
}

main().catch((e) => { console.error(e); process.exit(1); });
