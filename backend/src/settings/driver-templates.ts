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
 * they are filled by odoRejectedText and the ferry bot with {stage} {km}
 * {startKm} {lastReturnKm} {last} {lastReturnDate} {vehicleNo} {exampleKm} {reason}.
 * rejectBelowLastReturn is shared by Car and Ferry START refusals.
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
  legStartCaption: string;
  legEndCaption: string;
  confirmRecorded: string;
  cancelDone: string;
  photoTooBig: string;
  photoGetFailed: string;
  odoDocumentAsPhoto: string;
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
  gateNotedFirstToast: string;
  gateReadyFirstToast: string;
  gateDepartFirstToast: string;
  tripChangeNotice: string;
  tripChangeAckButton: string;
  tripChangeAckToast: string;
  liveShareNotice: string;
  departDoneToast: string;
  gateReadyToast: string;
  odoAutoReadyPrompt: string;
  odoAutoNoTrip: string;
  odoDepartNext: string;
  nextTripBlockedToast: string;
  odoOtherTripActive: string;
  carBackTapFirst: string;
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
  btnDepart: string;
  btnBackAtOffice: string;
  btnLate: string;
  btnRequesterArrived: string;
  btnRequesterArrivedDone: string;
  btnBothTrips: string;
  btnReportIssue: string;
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
  // --- Report Issue chat flow (location → photo → End Odometer) ---
  issueAskLocation: string;
  issueAskPhoto: string;
  issueAskEndOdo: string;
  issueAskLocationFirst: string;
  issueAskEndOdoNumber: string;
  issuePhotoTooBig: string;
  issuePhotoGetFailed: string;
  issueEndOdoNeedsPhoto: string;
  issueEndOdoInvalid: string;
  issueReported: string;
  issueReportFailed: string;
  issueCancelled: string;
  issueStartToast: string;
  // --- phase 5: issue / replacement / INCOMPLETE notices (in-app + Telegram mirror) ---
  carIssueRequesterTitle: string;
  carIssueRequesterBody: string;
  carIssueAdminTitle: string;
  carIssueAdminBody: string;
  carIssueLocationPart: string;
  carIssueEndOdoPart: string;
  carReplacementAssignedTitle: string;
  carReplacementAssignedBody: string;
  carReplacementDriverNote: string;
  carRequestIncompleteTitle: string;
  carRequestIncompleteBody: string;
  // --- phase 7: waiting handover + superseded odometer notices (in-app + Telegram mirror) ---
  carWaitingHandoverAdminTitle: string;
  carWaitingHandoverAdminBody: string;
  carOdoSupersededTitle: string;
  carOdoSupersededBody: string;
  // --- Driver handover (Take Over / Hand Over) ---
  btnTakeOver: string;
  btnHandOver: string;
  handoverRequestText: string;
  handoverCardWaiting: string;
  handoverCardDone: string;
  takeoverAskPhoto: string;
  takeoverAskOdo: string;
  takeoverOdoNeedsPhoto: string;
  takeoverOdoInvalid: string;
  takeoverPhotoTooBig: string;
  takeoverPhotoGetFailed: string;
  takeoverCancelled: string;
  takeoverDone: string;
  takeoverWaitingHandover: string;
  takeoverStartToast: string;
  takeoverDoneToast: string;
  takeoverWaitingHandoverToast: string;
  handoverRecordedToast: string;
  handoverDoneToast: string;
  // --- Phase C: old driver brings the swapped-out car back ---
  legReturnCard: string;
  btnLegReturn: string;
  legReturnDone: string;
  legReturnAskPhoto: string;
  legReturnAskOdo: string;
  legReturnOdoNeedsPhoto: string;
  legReturnOdoInvalid: string;
  legReturnCancelled: string;
  legReturnFailed: string;
  legReturnStartToast: string;
  ferryCancelButton: string;
  ferryCommandWhileOdoPending: string;
  ferryNotDriver: string;
  ferryAskPhoto: string;
  ferryAskNumber: string;
  ferryNumberSavedAskPhoto: string;
  ferryAskReturnPhoto: string;
  ferryAskReturnNumber: string;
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
  ferryLiveCarBlock: string;
  ferryCarHeldBlock: string;
  ferryOldLegBlock: string;
  ferryOpenTripBlock: string;
  ferryLatePhotoAttached: string;
  ferryLatePhotoExpired: string;
  ferryLatePhotoAlready: string;
  ferryLatePhotoSamePhoto: string;
  ferryLatePhotoNoMatch: string;
  reminderStaleCarReturn: string;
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
  carWrongVehicleAdminTitle: string;
  carWrongVehicleAdminBody: string;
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
  noShowWaitDriverTitle: string;
  noShowWaitDriverBody: string;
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
  ferryAutoReleasedDriver: string;
  ferryAutoReleasedAdmin: string;
  ferryAdminAutoCompleted: string;
  ferryAutoReleasedFollowUp: string;
  ferryWhatNumberOnly: string;
  ferryWhatPhotoAndNumber: string;
  ferryRejectedReasonFallback: string;
  ferrySummaryFooter: string;
  ferryReturnPhotoMissing: string;
  ferryReturnPhotoSamePhoto: string;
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
  requestT30Title: string;
  requestT30Body: string;
  requesterOverdueTitle: string;
  requesterOverdueBody: string;
  waitCapReachedText: string;
  adminWaitCapTitle: string;
  adminWaitCapBody: string;
  adminWaitCapButton: string;
  adminWaitReasonPrompt: string;
  adminWaitExtendedText: string;
  adminWaitExtendedBody: string;
  etaClashAdminBody: string;
  reminderWindowEndingDriver: string;
  reminderWindowEndingDriverTitle: string;
  reminderWindowEndingDriverBody: string;
  reminderWindowEndingAdminTitle: string;
  reminderWindowEndingAdminBody: string;
  etaFooterNote: string;
  reminderOverdueDriver: string;
  // --- phase 4: shared bits for /car and /meeting forms ---
  notLinkedAccount: string;
  btnSubmit: string;
  btnCancel: string;
  toastExtraShown: string;
  toastExtraHidden: string;
  toastNotAuthorized: string;
  dayToday: string;
  dayTomorrow: string;
  // --- phase 4: /car command ---
  carHelpCard: string;
  carNoTrips: string;
  carTripStatusPending: string;
  carTripStatusApproved: string;
  carTripStatusInProgress: string;
  carTripsCancelButton: string;
  carCancelConfirm: string;
  carCancelDone: string;
  carCancelDoneToast: string;
  carCancelFailed: string;
  carCancelFailedToast: string;
  carCancelCannot: string;
  carCancelNotYours: string;
  carShiftConfirm: string;
  carShiftDone: string;
  carToastStaleCard: string;
  carToastExpired: string;
  carFormExpired: string;
  carCancelledText: string;
  carCancelToast: string;
  carCancelAlreadyToast: string;
  carUnknownFields: string;
  carWarnDateUnknown: string;
  carWarnPax: string;
  carReqDestination: string;
  carReqStart: string;
  carReqEnd: string;
  carReqPast: string;
  carToastNeedMore: string;
  carToastSubmitting: string;
  carToastSubmitted: string;
  carSubmittedText: string;
  carToastSubmitFailed: string;
  carSubmitError: string;
  carToastNewForm: string;
  carToastReturnReady: string;
  carToastSlotUpdated: string;
  carToastBadDay: string;
  carToastNoPax: string;
  carToastPax: string;
  carToastStart: string;
  carDayToast: string;
  carWarnPastTime: string;
  carWarnAfterClose: string;
  carCardTitle: string;
  carReturnWizardTitle: string;
  carCardDestinationSet: string;
  carCardDestinationAsk: string;
  carCardPickupSet: string;
  carCardPickupAsk: string;
  carCardDay: string;
  carCardTime: string;
  carCardEnd: string;
  carWizardDatePrompt: string;
  carWizardStartPrompt: string;
  carWizardEndPrompt: string;
  carWizardPaxPrompt: string;
  carWizardReadyPrompt: string;
  carBtnUndo: string;
  carBtnChangeEta: string;
  carToastUndone: string;
  carToastNothingToUndo: string;
  carToastEnd: string;
  carWarnStartTooLate: string;
  carReqPax: string;
  carCardTimeInvalid: string;
  carCardDateTimeAsk: string;
  carCardPax: string;
  carCardPurpose: string;
  carCardNotes: string;
  carCardEtaCustomOk: string;
  carCardEtaCustomAsk: string;
  carCardEtaHintHalf: string;
  carCardEtaHintFull: string;
  carCardHint: string;
  carCardLateHint: string;
  carCardQuickHint: string;
  carChooserTitle: string;
  carChooserReturn: string;
  carChooserNew: string;
  carBtnReturn: string;
  carBtnNew: string;
  carReturnTitle: string;
  carReturnTime: string;
  carReturnTimeInvalid: string;
  carReturnTimeAsk: string;
  carReturnPickup: string;
  carReturnPickupAsk: string;
  carReturnPickupAutoNote: string;
  carReturnPax: string;
  carReturnEta: string;
  carReturnWriteHint: string;
  carDaySuffixToday: string;
  carDaySuffixTomorrow: string;
  // --- phase 4: /meeting command ---
  meetFormExpired: string;
  meetCancelledText: string;
  meetToastExpired: string;
  meetUnknownFields: string;
  meetWarnDateUnknown: string;
  meetWarnAttendees: string;
  meetWarnType: string;
  meetStaleCard: string;
  meetToastStart: string;
  meetToastEnd: string;
  meetToastType: string;
  meetToastItOn: string;
  meetToastItOff: string;
  meetToastDriverOn: string;
  meetToastDriverOff: string;
  meetToastCancelDone: string;
  meetToastUnknownButton: string;
  meetReqTitle: string;
  meetReqStart: string;
  meetReqEndUnknown: string;
  meetReqEndAfterStart: string;
  meetToastNeedMore: string;
  meetToastSubmitting: string;
  meetToastSubmitted: string;
  meetSubmittedText: string;
  meetToastSubmitFailed: string;
  meetSubmitError: string;
  meetCardTitle: string;
  meetCardTitleSet: string;
  meetCardTitleAsk: string;
  meetCardDateSet: string;
  meetWizardDatePrompt: string;
  meetWizardStartPrompt: string;
  meetWizardEndPrompt: string;
  meetWizardAttendeesPrompt: string;
  meetWizardReadyPrompt: string;
  meetWizardBadChoice: string;
  meetToastDate: string;
  meetToastAttendees: string;
  meetBtnUndo: string;
  meetToastUndone: string;
  meetToastNothingToUndo: string;
  meetCardStartSet: string;
  meetCardStartInvalid: string;
  meetCardStartAsk: string;
  meetCardEndSet: string;
  meetCardEndInvalid: string;
  meetCardEndAsk: string;
  meetCardTypeLine: string;
  meetTypeExternal: string;
  meetTypeInternal: string;
  meetOptNamesOn: string;
  meetOptNamesOff: string;
  meetOptItOn: string;
  meetOptItOff: string;
  meetOptDriverOn: string;
  meetOptDriverOff: string;
  meetOptServicesOn: string;
  meetOptServicesOff: string;
  meetOptExternalOn: string;
  meetOptExternalOff: string;
  meetOptNotesOn: string;
  meetOptNotesOff: string;
  meetExtraHint: string;
  meetCardHint: string;
  meetBtnExtraShow: string;
  meetBtnExtraHide: string;
  meetBtnTypeExternal: string;
  meetBtnTypeInternal: string;
  meetBtnItOn: string;
  meetBtnItOff: string;
  meetBtnDriverOn: string;
  meetBtnDriverOff: string;
  // --- vehicle confirmation before odometer capture ---
  vehConfirmText: string;
  vehConfirmYes: string;
  vehConfirmNo: string;
  vehConfirmWrongVehicle: string;
  // --- driver notices, binding & meeting driver request ---
  toastAlreadyDone: string;
  driverReassignNotice: string;
  driverTimeChangeNotice: string;
  driverCancelledNotice: string;
  driverBindInvalid: string;
  driverBindExpired: string;
  driverBindInUse: string;
  driverBindLinked: string;
  meetDriverCard: string;
  digDayTitle: string;
  digDayHeld: string;
  digDayNoBack: string;
  digDayMileage: string;
  digDayFooter: string;
  digShiftTitle: string;
  digShiftOnRoad: string;
  digShiftDelayed: string;
  digShiftToday: string;
  digShiftBlocked: string;
  digShiftDistance: string;
  digWeeklyTitle: string;
  digWeeklyPerVehicle: string;
  digWeeklyFlagged: string;
  digFerryTitle: string;
  digFerryStarted: string;
  digFerryReturned: string;
  digFerryOpen: string;
  digFerryCorrected: string;
  digFerryCancelled: string;
  digFerrySummary: string;
  digDayHeldItem: string;
  digDayNoBackItem: string;
  digDayMileageItem: string;
  digDayLate: string;
  digShiftOnRoadItem: string;
  digShiftDelayedItem: string;
  digShiftTodayItem: string;
  digShiftBlockedItem: string;
  digShiftDistanceItem: string;
  digWeeklyItem: string;
  digMore: string;
  digFerryStartedItem: string;
  digFerryReturnedItem: string;
  digFerryOpenItem: string;
  digFerryCorrectedItem: string;
  digFerryCancelledItem: string;
  digFerryOpenStatePhoto: string;
  digFerryOpenStateMissing: string;
  digFerryOpenStateOut: string;
  digFerryLate: string;
  digFerryAuto: string;
  digFerryCorrectedNoReadings: string;
  digFerryCorrectedNoNote: string;
  carsReadyAssignTitle: string;
  carsReadyAssignBody: string;
  carsEtaTitleClash: string;
  carsEtaTitle: string;
  carsEtaBodyLate: string;
  carsEtaBodyOnTime: string;
  carsUpdatedItem: string;
  carsAssignChangedVehicle: string;
  carsAssignChangedDriver: string;
  carsAssignChangedDriverGeneric: string;
  carsAssignChangedSchedule: string;
  carsCancelTitleRequester: string;
  carsCancelTitleAdmin: string;
  carsCancelBodyRequester: string;
  carsCancelBodyAdmin: string;
  carsAdminCloseTitle: string;
  carsAdminCloseBody: string;
  tripAutoCompletedBody: string;
  tripEscalatedTitle: string;
  tripEscalatedBody: string;
  tripEscalatedNoteReminded: string;
  tripEscalatedNoteNoTelegram: string;
  tripStartPassedBodyPending: string;
  tripStartPassedBodyApproved: string;
  tripExpiredAdminBodyAssigned: string;
  tripExpiredAdminBodyNoCar: string;
  ferryStallTitle: string;
  ferryStallBody: string;
  ferryStallPhotoMissing: string;
  ferryStallNoPhoto: string;
  announcementFallbackTitle: string;
  procPricingTitle: string;
  procItApprovedTitle: string;
  procItReturnedTitle: string;
  procItApprovedBody: string;
  procCategoryCorrectedItem: string;
  poCreatedTitle: string;
  poApprovedTitle: string;
  poCreatedBody: string;
  poApprovedBody: string;
  poGoodsBodyCollect: string;
  poGoodsBodyService: string;
  poRequestCompleteBody: string;
  invCancelDefaultBody: string;
  invNotFulfilledDefaultBody: string;
  invReorderTitle: string;
  invReorderBody: string;
  invReorderItem: string;
  wfRejectedInternalBody: string;
  wfReturnedDefaultBody: string;
  wfApproverSubmittedTitle: string;
  wfApproverSubmittedBody: string;
  wfApproverNextTitle: string;
  wfApproverNextBody: string;
  wfApproverEscalatedTitle: string;
  wfApproverEscalatedBody: string;
  wfApproverUrgentTitle: string;
  wfApproverUrgentBody: string;
  fleetExpiryDriverTitle: string;
  fleetExpiryDocTitle: string;
  fleetExpiryBody: string;
  fleetExpiryWhenExpired: string;
  fleetExpiryWhenToday: string;
  fleetExpiryWhenInDays: string;
  licenseExpiredTitle: string;
  licenseExpiringTitle: string;
  licenseExpiredBody: string;
  licenseExpiringBody: string;
  clamavStaleTitle: string;
  clamavStaleBody: string;
  clamavStaleAgeMore: string;
  clamavStaleAgeHours: string;
  clamavUnavailableTitle: string;
  clamavUnavailableBody: string;
  clamavUnreachable: string;
  tgMirrorAlertTitle: string;
  tgMirrorAlertBody: string;
  carAdminEditedTitle: string;
  carAssignedRequesterTitle: string;
  carAssignedRequesterBody: string;
  carSharedLiveRequesterTitle: string;
  carSharedLiveRequesterBody: string;
  carAssignmentChangedTitle: string;
  carAssignedDriverTitle: string;
  carAssignedDriverBody: string;
  carTimeChangedTitle: string;
  carTimeChangedBody: string;
  carTripCompletedTitle: string;
  carTripCompletedBody: string;
  carManualCloseRequesterTitle: string;
  carManualCloseRequesterBody: string;
  tripStartingSoonTitle: string;
  tripStartingSoonBody: string;
  tripOdometerNotCapturedTitle: string;
  tripOdometerNotCapturedBody: string;
  tripAutoClosedAdminTitle: string;
  tripAutoClosedAdminBody: string;
  tripWindowEndedAdminTitle: string;
  tripWindowEndedAdminBody: string;
  tripStartPassedTitle: string;
  tripNoVehicleAssignedTitle: string;
  tripNoVehicleAssignedBody: string;
  tripClosedUnservedTitle: string;
  tripOdometerMissingTitle: string;
  tripOdometerMissingBody: string;
  tripServiceDueTitle: string;
  tripServiceDueBody: string;
  tripOverdueTitle: string;
  tripOverdueBody: string;
  tripReturnOverdueTitle: string;
  tripReturnOverdueBody: string;
  announcementNotifyTitle: string;
  announcementPriorityRaisedTitle: string;
  supplyApprovedTitle: string;
  supplyApprovedBody: string;
  supplyBuyingTitle: string;
  supplyBuyingBody: string;
  supplyReadyToCollectTitle: string;
  supplyReadyToCollectBody: string;
  supplyOutOfStockTitle: string;
  supplyOutOfStockBody: string;
  supplyHandedOverTitle: string;
  supplyHandedOverBody: string;
  supplyPartlyIssuedTitle: string;
  supplyPartlyIssuedBody: string;
  supplyCollectionConfirmedTitle: string;
  supplyCollectionConfirmedBody: string;
  supplyCancelledTitle: string;
  supplyNotFulfilledTitle: string;
  lowStockAlertTitle: string;
  lowStockAlertBody: string;
  supplyStillWaitingTitle: string;
  supplyStillWaitingBody: string;
  supplyNotCollectedTitle: string;
  supplyNotCollectedBody: string;
  workflowApprovalFallbackTitle: string;
  workflowApprovalFallbackBody: string;
  workflowApprovedIntermediateTitle: string;
  workflowApprovedIntermediateBody: string;
  workflowApprovedAutoAdminTitle: string;
  workflowApprovedAutoAdminBody: string;
  workflowApprovedFinalTitle: string;
  workflowApprovedFinalBody: string;
  workflowRejectedTitle: string;
  workflowReturnedTitle: string;
  workflowWithdrawnTitle: string;
  workflowWithdrawnBody: string;
  workflowCancelledByAdminTitle: string;
  workflowCancelledByAdminBody: string;
  workflowEscalatedRequesterTitle: string;
  workflowEscalatedRequesterBody: string;
  workflowUrgentSlaRequesterTitle: string;
  workflowUrgentSlaRequesterBody: string;
  workflowHeadStepPassedTitle: string;
  workflowHeadStepPassedBody: string;
  procurementPricingNeededBody: string;
  procurementPricedTitle: string;
  procurementPricedBody: string;
  procurementCategoryCorrectedTitle: string;
  procurementCategoryCorrectedBody: string;
  poGoodsReceivedTitle: string;
  poItemsArrivedTitle: string;
  poItemsArrivedBody: string;
  poRequestCompleteTitle: string;
  fleetAbsenceTitle: string;
  fleetAbsenceBody: string;
  delegationReceivedTitle: string;
  delegationReceivedBody: string;
  assignNoPerm: string;
  assignNoPermission: string;
  assignDriverHasLiveTrip: string;
  assignRequestNotFound: string;
  assignAlreadyActive: string;
  assignWrongStatus: string;
  assignWindowEnded: string;
  assignFailed: string;
  carMyTripsHeader: string;
  assignQueueEmpty: string;
  assignQueueHeader: string;
  assignQueueItem: string;
  assignNotAuthorizedToast: string;
  assignBtnExpired: string;
  assignPickVehicleToast: string;
  assignVehicleTitle: string;
  assignVehicleNoAvail: string;
  assignHeldNote: string;
  assignPastWindowWarn: string;
  assignPickDriverTitle: string;
  assignNoDriverButton: string;
  assignPickDriverToast: string;
  assignRequestNotFoundShort: string;
  assignRequestOrVehicleNotFound: string;
  assignNotAssignable: string;
  assignPickDriverLine: string;
  assignAssignedCard: string;
  assignAssignedToast: string;
  assignFailedCard: string;
  assignFailedToast: string;
  etaNotFoundToast: string;
  etaNotFoundCard: string;
  etaNotAuthorizedToast: string;
  etaInvalidTime: string;
  etaSavedToast: string;
  etaSavedCard: string;
  tgTestMessage: string;
  tgJoinRequestTitle: string;
  tgJoinRequestBody: string;
  tgUnlinkNotice: string;
  meetEndHandlerNotReady: string;
  meetEndChatNotLinked: string;
  meetEndRequestNotFound: string;
  meetEndAlreadyEnded: string;
  meetEndNotLive: string;
  meetEndNoPermission: string;
  meetEndFailed: string;
  meetEndDoneButton: string;
  meetEndToast: string;
  openInAmsButton: string;
  announcementCardHeading: string;
  announcementCodeLine: string;
  announcementAckButton: string;
  announcementAlbumCaption: string;
  announcementUnackedTitle: string;
  announcementUnackedBody: string;
  driverTimeChangeNote: string;
  driverCancelByAdmin: string;
  driverCancelByRequester: string;
  driverCancelReason: string;
  carsCloseAdminNotice: string;
  ferryStartedTitle: string;
  ferryStartedBody: string;
  meetRoomCard: string;
  meetEndMeetingButton: string;
  meetApprovedWaitRoom: string;
  meetEndReminder: string;
  meetExtendTimeButton: string;
  meetExtendCard: string;
  meetExtendBtn15: string;
  meetExtendBtn30: string;
  meetExtendBtn60: string;
  meetExtendBtn120: string;
  meetExtendChooseToast: string;
  meetExtendNotReady: string;
  meetExtendToast: string;
  meetExtendedCard: string;
  meetRsvpJoinButton: string;
  meetRsvpBusyButton: string;
  meetRsvpJoinedStamp: string;
  meetRsvpBusyStamp: string;
  meetRsvpJoinToast: string;
  meetRsvpBusyToast: string;
  meetAssignedTitleChanged: string;
  meetAssignedTitleNew: string;
  meetAssignedBodyChanged: string;
  meetAssignedBodyNew: string;
  meetRemovedTitle: string;
  meetRemovedBody: string;
  meetTimeChangedTitle: string;
  meetTimeChangedBody: string;
  meetCompletedTitle: string;
  meetCompletedBody: string;
  meetUnassignedTitle: string;
  meetUnassignedBody: string;
  meetUnassignedItem: string;
  meetCancelledByAdminTitle: string;
  meetCancelledByAdminBody: string;
  meetCancelledToAdminTitle: string;
  meetCancelledToAdminBody: string;
  meetItTitle: string;
  meetItBody: string;
  meetApprovedTitle: string;
  meetApprovedBody: string;
  meetInviteTitle: string;
  meetInviteBody: string;
  meetRsvpSummaryTitle: string;
  meetRsvpSummaryBody: string;
  // --- user bind, join & announcement acknowledgement ---
  bindInvalid: string;
  userBindInvalid: string;
  userBindExpired: string;
  userBindInUse: string;
  userBindLinked: string;
  joinAlreadyLinked: string;
  joinWelcome: string;
  joinApprovedUser: string;
  joinApprovedDriver: string;
  joinRejected: string;
  joinReassigned: string;
  ackNotLinked: string;
  ackClosed: string;
  ackNotTargeted: string;
  ackAlready: string;
  ackButtonDone: string;
  ackThanks: string;
  // --- admin approval card on Telegram ---
  approvalCard: string;
  approvalBtnApprove: string;
  approvalBtnReject: string;
  approvalShift30: string;
  approvalShift60: string;
  approvalBtnOpen: string;
  approvalBtnAssignCar: string;
  approvalApprovedCard: string;
  approvalIntermediateCard: string;
  approvalIntermediateToast: string;
  approvalApprovedToast: string;
  approvalApproveFailedCard: string;
  approvalApproveFailedToast: string;
  approvalRejectPrompt: string;
  approvalRejectPromptToast: string;
  approvalRejectExpired: string;
  approvalRejectCancelled: string;
  approvalRejectedCard: string;
  approvalRejectFailed: string;
  approvalOpenToast: string;
  approvalShiftBadRequest: string;
  approvalShiftNoPerm: string;
  approvalShiftNotPending: string;
  approvalShiftStale: string;
  approvalShiftNotFound: string;
  approvalShiftFailed: string;
  approvalRequestNotFound: string;
  approvalRejectNotPending: string;

  // --- conditional / variable notification fragments & digest details ---
  carAssignedDriverNote: string;
  carAssignedSharedNote: string;
  carAssignedLiveShareNote: string;
  carAssignedSpecialNote: string;
  carTimeChangeNote: string;
  carsReadyPickupNote: string;
  carsReadyWhen: string;
  carsReadyPax: string;
  carsReadyTypeNote: string;
  carsEtaReporterUser: string;
  carsEtaReporterDriver: string;
  carsEtaVehicle: string;
  carsEtaClashNote: string;
  carsUpdatedFieldDestination: string;
  carsUpdatedFieldPurpose: string;
  carsUpdatedFieldPassengers: string;
  carsUpdatedFieldDriver: string;
  carsUpdatedFieldInstructions: string;
  carsUpdatedYes: string;
  carsUpdatedNoSelfDrive: string;
  carManualCloseEstimated: string;
  carsCloseKm: string;
  carsCloseDistance: string;
  tripStartingSoonToday: string;
  tripStartingSoonTomorrow: string;
  tripStartingSoonDriverNote: string;
  tripOverdueNoteNudged: string;
  tripOverdueNoteStopped: string;
  tripOverdueNoteNoTelegram: string;
  tripOdometerMissingDriverNote: string;
  tripOdometerMissingJoin: string;
  tripOdometerMissingReady: string;
  tripOdometerMissingBack: string;
  announcementDefaultLabel: string;
  announcementCodePart: string;
  announcementUnackedSeparator: string;
  announcementUnackedMore: string;
  invShortageItem: string;
  invLowStockReservedNote: string;
  invReorderReservedNote: string;
  invReorderFallbackLevel: string;
  invReorderCostNote: string;
  invReorderItemWordOne: string;
  invReorderItemWordMany: string;
  supplyDayPlural: string;
  wfUrgentNextNotified: string;
  wfUrgentLastApprover: string;
  wfApproverRoleFallback: string;
  procPricingItem: string;
  procPricingListSeparator: string;
  poRequestCompleteAssets: string;
  poListNone: string;
  poDocFallback: string;
  fleetAbsenceFullDay: string;
  fleetAbsenceHalfDay: string;
  fleetAbsenceMorning: string;
  fleetAbsenceEvening: string;
  fleetAbsenceReasonNote: string;
  fleetAbsenceClashNote: string;
  licenseDayPlural: string;
  clamavMetaVersion: string;
  clamavMetaDefinitions: string;
  clamavMetaDate: string;
  clamavMetaSeparator: string;
  clamavStalePartsSuffix: string;
  meetRoomLocationNote: string;
  meetRoomCardLocation: string;
  meetTimeChangeNote: string;
  meetDriverPhoneNote: string;
  tgJoinWhoSeparator: string;
  tgJoinUsername: string;
  fallbackDriver: string;
  fallbackVehicle: string;
  fallbackDriverLower: string;
  fallbackVehicleLower: string;
  fallbackRequester: string;
  fallbackCar: string;
  fallbackNoDriver: string;
  fallbackVehicleWord: string;
  fallbackUnknown: string;
  fallbackDash: string;
  digWeeklySummary: string;
  digWeeklyPerKm: string;
  digWeeklyLitres: string;
  digWeeklyPartKm: string;
  digWeeklyPartFuel: string;
  digWeeklyPartLitres: string;
  digWeeklyPartPerKm: string;
  digWeeklyFlag: string;
  digShiftEtaSuffix: string;
  digShiftDriverSuffix: string;
  digShiftReasonFallback: string;
  digFerryOutFor: string;
  digFerryCorrectedReadings: string;
  digFerryTripOne: string;
  digFerryTripMany: string;
  digFerryTop: string;
}

export const DRIVER_TEMPLATES_KEY = 'telegram.driver.templates';
/** Change log row: who changed the wording, when, and the wording before that change. */
export const DRIVER_TEMPLATES_HISTORY_KEY = 'telegram.driver.templates.history';
export interface DriverTemplateHistoryEntry {
  id: string;
  at: string;
  by: string;
  byUsername?: string;
  changed: string[];
  before: DriverTemplates;
  restoredFrom?: string;
}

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
  bareNumberKept: "🔢 ဂဏန်း {km} ကို မှတ်ထားပါတယ် — live trip တစ်ခုတည်းသာဆိုရင် Ready ကို နှိပ်ရန် မလိုပါ။\nယခု odometer ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷 (ဂဏန်း ပြန်ရိုက်စရာ မလိုပါ)",
  recordSuccessReady: "✅ Odometer {km} km မှတ်တမ်းတင်ပြီး — ကျေးဇူးတင်ပါသည်\n🚦 ခရီးစဉ် စတင်ပြီး (Ready)\n📨 Requester ဆီကို Ready ပို့လိုက်ပါပြီ။",
  recordSuccessBack: "✅ Odometer {km} km မှတ်တမ်းတင်ပြီး — ကျေးဇူးတင်ပါသည်\n🏁 ရုံးပြန်ရောက် မှတ်တမ်းတင်ပြီး (Back at Office)",
  legStartCaption: "🟢 Start Odometer — {km} km\n🚗 {docNumber} · {vehicleNo}\n🕒 {time}",
  legEndCaption: "🔴 End Odometer — {km} km\n🚗 {docNumber} · {vehicleNo}\n🕒 {time}",
  confirmRecorded: "✅ Odometer {km} km မှတ်တမ်းတင်ပြီး",
  cancelDone: "🛣️ Odometer ထည့်သွင်းမှု ပယ်ဖျက်ပြီး — Administration မှ နောက်မှ ထည့်နိုင်သည်",
  photoTooBig: "⚠️ ဓာတ်ပုံ ကြီးလွန်းသည် (အများဆုံး 5 MB) — သေးငယ်သော ဓာတ်ပုံ ပြန်ပို့ပါ",
  photoGetFailed: "⚠️ ဓာတ်ပုံ မရယူနိုင်ပါ — ထပ်ပို့ပါ",
  odoDocumentAsPhoto: "📎 ဒီဓာတ်ပုံကို Document အဖြစ် ပို့ထားပါတယ် — odometer ဒက်ရှ်ဘုတ် ဓာတ်ပုံကို Photo အဖြစ် ပြန်ပို့ပါ။ (ဖုန်းရဲ့ ဓာတ်ပုံရွေးချယ်ရာမှာ Photo ကို ရွေးပါ)",
  photoReceivedAskNumber: "✅ ဓာတ်ပုံ ရပါပြီ — ယခု odometer ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210)",
  photoConfirmText: "📷 ဓာတ်ပုံ ရပါပြီ — သင်ရိုက်ထည့်ထားတဲ့ ဂဏန်း {km} နှင့် ဒီဓာတ်ပုံ ကိုက်ညီပါသလား?",
  fixNumberPrompt: "🔢 မှန်ကန်တဲ့ odometer ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) — ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ",
  fixNumberToast: "ဂဏန်း ပြန်ရိုက်ပါ",
  confirmExpiredToast: "အချိန်ကုန်သွားပြီ — ဂဏန်း ပြန်ရိုက်ပါ",
  confirmNoNumberToast: "မှတ်တမ်းတင် မရပါ — ဂဏန်း ပြန်ရိုက်ပါ",
  confirmDoneToast: "မှတ်တမ်းတင်ပြီး",
  confirmFailedToast: "မှတ်တမ်းတင် မရပါ",
  rejectBelowDeparture: "⚠️ ပြန်ရောက် odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ\nစထွက်ချိန် odometer ဂဏန်းက \"{startKm} km\" ဖြစ်နေသဖြင့် ပြန်ရောက် ဂဏန်း {km} km သည် စထွက်ချိန်ထက် နည်းနေပါသည်။\nမှန်သော ပြန်ရောက် odometer ဂဏန်းအသစ်နှင့် ဒက်ရှ်ဘုတ် ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။ ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။\n(ပယ်ဖျက်ရန် /cancel ဟု ရိုက်ပါ)",
  rejectBelowLastReturn: "⚠️ နောက်ဆုံး Odometer ဂဏန်းက {lastReturnKm} ဖြစ်ပါသည်။\n🚗 Vehicle {vehicleNo}\nအခု ပို့ထားတာက {km} ဖြစ်ပြီး {lastReturnKm} ထက် နည်းနေပါသည်။\nဒီဟာကို မှန်လား အရင် စစ်ပေးပါ။ ပြီးရင် လက်ရှိ Odometer Photo ကို ပို့ပေးပါ။",
  rejectGeneric: "⚠️ {stage} odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ — {reason}\nမှန်သော ဂဏန်းအသစ်နှင့် odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ — ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။ ပယ်ဖျက်ရန် /cancel",
  rejectRetryPrompt: "⚠️ {reason} — ဂဏန်းအသစ် + odometer ဓာတ်ပုံအသစ် ပြန်ပို့ပါ သို့မဟုတ် ပယ်ဖျက်ရန် /cancel",
  rejectSamePhotoCar: "⚠️ {stage} odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ\nပို့လိုက်သော ဓာတ်ပုံသည် အခြားတစ်ဖက် odometer အတွက် အသုံးပြုထားသော ဓာတ်ပုံနှင့် တူနေပါသည် — ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံအသစ် ပြန်ရိုက်ပြီး ဂဏန်းနှင့်အတူ ပို့ပါ။\n(ပယ်ဖျက်ရန် /cancel)",
  rejectSamePhotoFerry: "⚠️ {stage} — ပို့လိုက်သော ဓာတ်ပုံသည် အခြားတစ်ဖက် odometer အတွက် အသုံးပြုထားသော ဓာတ်ပုံနှင့် တူနေပါသည်။\nodometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ဂဏန်းနှင့် တွဲပြီး ပြန်ပို့ပါ။",
  gateNotedFirstToast: "📝 Ready မလုပ်မီ \"✓ Noted\" ကို အရင်နှိပ်ပါ",
  gateReadyFirstToast: "🛣️ မထွက်ခွာမီ odometer ဓာတ်ပုံ + ဂဏန်း (Ready) ကို auto-accept ဖြင့် အရင်ပြီးပါ — ပြီးမှ Depart / Back at Office",
  gateDepartFirstToast: "🚗 Ready ပြီးရင် Depart ကို အရင်နှိပ်ပါ — ပြီးမှ Back at Office",
  tripChangeNotice: "✏️ <b>ခရီးစဉ် အချက်အလက် ပြောင်းလဲထားပါသည် — {doc}</b>\nAdministration က အောက်ပါအချက်အလက်များကို ပြောင်းလဲထားပါသည်။\n{changes}\n\nပြောင်းလဲမှုကို သိရှိကြောင်း အတည်ပြုရန် အောက်က ခလုတ်ကို နှိပ်ပါ။",
  tripChangeAckButton: "✅ သိပါပြီ (Acknowledge)",
  tripChangeAckToast: "✅ သိရှိကြောင်း မှတ်တမ်းတင်ပြီးပါပြီ",
  liveShareNotice: "🔔 <b>ခရီးစဉ် မျှဝေထားပါသည် — {doc}</b>\n{partner} ({destination} · {requester}) ကို သင့်လက်ရှိခရီးစဉ်နှင့် မျှဝေထားပါသည်။\nTrip Details Card တွင် Shared trip အဖြစ် ပြထားပါသည်။\n\nသိရှိကြောင်း အတည်ပြုရန် အောက်က ခလုတ်ကို နှိပ်ပါ။",
  departDoneToast: "🚗 ထွက်ခွာပြီ — Requester ရဲ့ ETA card ပို့ပြီးပါပြီ",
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
  btnDepart: "🚗 Depart",
  btnBackAtOffice: "🏁 Back at Office",
  btnLate: "⏰ နောက်ကျ",
  btnRequesterArrived: "✅ Requester ရောက်ပြီ",
  btnRequesterArrivedDone: "✅ Requester ရောက်ပြီ · {time}",
  btnBothTrips: "🏁 Back at Office — BOTH trips",
  btnReportIssue: "🔧 Report Issue",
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
  issueAskLocation: "🔧 ပြဿနာ တင်ပြရန် — ကားပျက်သွားသည့် နေရာကို ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip ဟု ရိုက်ပါ)။ ရပ်ရန် /cancel ကို ရိုက်ပါ။",
  issueAskPhoto: "📸 ဒက်ရှ်ဘုတ် သို့မဟုတ် ပျက်စီးသည့်နေရာ၏ ဓာတ်ပုံကို ပို့ပါ (သို့မဟုတ် ကျော်ရန် Skip ဟု ရိုက်ပါ)။",
  issueAskEndOdo: "🔢 ကား A ၏ ပြီးဆုံး odometer ဂဏန်းကို ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip)။",
  issueAskLocationFirst: "နေရာကို အရင် စာသားဖြင့် ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip)။",
  issueAskEndOdoNumber: "ပြီးဆုံး odometer ဂဏန်းကို (km) ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip)။",
  issuePhotoTooBig: "⚠️ ဓာတ်ပုံ ကြီးလွန်းပါသည် (အများဆုံး 5 MB) — ပိုသေးသော ဓာတ်ပုံ ပို့ပါ သို့မဟုတ် ကျော်ရန် Skip။",
  issuePhotoGetFailed: "⚠️ ဓာတ်ပုံကို ရယူ၍ မရပါ — ထပ်ပို့ပါ သို့မဟုတ် ကျော်ရန် Skip။",
  issueEndOdoNeedsPhoto: "ပြီးဆုံး odometer အတွက် ဓာတ်ပုံ လိုအပ်ပါသည် — ဓာတ်ပုံမပါဘဲ တင်ပြရန် Skip ဟု ရိုက်ပါ၊ သို့မဟုတ် /cancel ပြီး ပြဿနာ တင်ပြရန် ကို ပြန်နှိပ်ကာ ဓာတ်ပုံပို့ပါ။",
  issueEndOdoInvalid: "ကား A ၏ ပြီးဆုံး odometer ဂဏန်းကို ကိန်းပြည့် ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ (သို့မဟုတ် ကျော်ရန် Skip)။",
  issueReported: "✅ ပြဿနာ တင်ပြပြီးပါပြီ — Administration မှ အစားထိုးကားကို စီစဉ်ပေးမည်ကို စောင့်ပါ။",
  issueReportFailed: "ပြဿနာ တင်ပြ၍ မရပါ — ခဏနေမှ ပြန်ကြိုးစားပါ သို့မဟုတ် Administration ကို အကြောင်းကြားပါ",
  issueCancelled: "ပြဿနာ တင်ပြမှုကို ပယ်ဖျက်ပြီးပါပြီ။",
  issueStartToast: "နေရာကို ရိုက်ထည့်ပါ…",
  carIssueRequesterTitle: "Issue reported — {doc}",
  carIssueRequesterBody: "Your trip is paused while Administration arranges a replacement car. Reason: {reason}{details}",
  carIssueAdminTitle: "Driver reported issue — {doc}",
  carIssueAdminBody: "{reason}{details}",
  carIssueLocationPart: " · Location: {location}",
  carIssueEndOdoPart: " · End odometer: {km} km",
  carReplacementAssignedTitle: "Replacement car assigned — {doc}",
  carReplacementAssignedBody: "{vehicle} ({model}) is the replacement{driverNote}. {oldVehicle} is under maintenance ({code}). A new trip card starts from Noted → Ready → Depart.",
  carReplacementDriverNote: " with driver {driver}",
  carRequestIncompleteTitle: "Request marked INCOMPLETE — {doc}",
  carRequestIncompleteBody: "No replacement car was available. Reason: {reason}",
  carWaitingHandoverAdminTitle: "Driver handover waiting — {doc}",
  carWaitingHandoverAdminBody: "{vehicle}: {oldDriver} → {driver}. Waiting for Hand Over and Take Over with the handover odometer.",
  carOdoSupersededTitle: "Start odometer superseded — {doc}",
  carOdoSupersededBody: "The earlier start odometer {km} km on {vehicle} is no longer used after the driver/car change.",
  btnTakeOver: "🤝 Take Over",
  btnHandOver: "🤝 Hand Over",
  handoverRequestText: "🤝 <b>ယာဉ်မောင်း လွှဲပြောင်းမှု — {doc}</b>\n{driver} က {vehicle} ကို လက်ခံယူမည်ဖြစ်သည်။ ကားကို လွှဲပြန်ပြီး Hand Over ကို နှိပ်ပါ။",
  handoverCardWaiting: "✅ <b>Hand Over မှတ်တမ်းတင်ပြီး — {doc}</b>\nယာဉ်မောင်းအသစ်က လွှဲပြောင်း odometer ဖြင့် လက်ခံယူရန် စောင့်နေသည်။\n{time}",
  handoverCardDone: "✅ <b>လွှဲပြောင်းမှု ပြီးဆုံးပါပြီ — {doc}</b>\nယာဉ်မောင်းအသစ် လက်ခံယူပြီးပါပြီ။\n{time}",
  takeoverAskPhoto: "🤝 လက်ခံယူရန် — ဒက်ရှ်ဘုတ် odometer ၏ ဓာတ်ပုံကို ပို့ပါ။",
  takeoverAskOdo: "🔢 လွှဲပြောင်း odometer ဂဏန်းကို ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ။",
  takeoverOdoNeedsPhoto: "ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံကို အရင် ပို့ပါ။",
  takeoverOdoInvalid: "လွှဲပြောင်း odometer ဂဏန်းကို ကိန်းပြည့် ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ။",
  takeoverPhotoTooBig: "ဓာတ်ပုံ ကြီးလွန်းပါသည် (အများဆုံး 5 MB) — ပိုသေးသော ဓာတ်ပုံ ပို့ပါ။",
  takeoverPhotoGetFailed: "ဓာတ်ပုံကို ရယူ၍ မရပါ — ထပ်ပို့ပါ။",
  takeoverCancelled: "လက်ခံယူမှုကို ပယ်ဖျက်ပြီးပါပြီ။",
  takeoverDone: "✅ လက်ခံယူပြီးပါပြီ — ခရီးစဉ်ကို သင်ဆက်လက်လုပ်ဆောင်ပါမည်။",
  takeoverWaitingHandover: "✅ လွှဲပြောင်း odometer မှတ်တမ်းတင်ပြီး — ယခင်ယာဉ်မောင်းက Hand Over နှိပ်ရန် စောင့်နေသည် (Administration မှ အတည်ပြုနိုင်သည်)။",
  takeoverStartToast: "ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံကို ပို့ပါ…",
  takeoverDoneToast: "✅ လက်ခံယူမှု အတည်ပြုပြီး",
  takeoverWaitingHandoverToast: "odometer ရပြီးသားဖြစ်သည် — Hand Over ကို စောင့်နေသည်။",
  handoverRecordedToast: "✅ Hand Over မှတ်တမ်းတင်ပြီး — ယာဉ်မောင်းအသစ် လက်ခံယူရန် စောင့်နေသည်။",
  handoverDoneToast: "✅ လွှဲပြောင်းမှု ပြီးဆုံးပြီး — ခရီးစဉ်ကို ယာဉ်မောင်းအသစ်ထံ ရောက်ပါပြီ။",
  legReturnCard: "🏁 <b>ကားအဟောင်း ပြန်လွှတ်ရန် — {doc}</b>\n{vehicle} ကို ရုံးသို့ ပြန်ယူလာပါ။ ယာဉ်မောင်းအသစ်: {driver}။ Back at Office ကို နှိပ်ပြီး ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံ + ဂဏန်းကို ပို့ပါ။",
  btnLegReturn: "🏁 Back at Office",
  legReturnDone: "✅ <b>ကားအဟောင်း ရုံးပြန်ရောက်ပြီ — {doc}</b>\n{vehicle} ရုံးရောက်ပါပြီ ({km} km)။",
  legReturnAskPhoto: "🏁 ကားအဟောင်း ပြန်လွှတ်ရန် — ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံကို ပို့ပါ။",
  legReturnAskOdo: "🔢 ပြန်ရောက် odometer ဂဏန်းကို ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ။",
  legReturnOdoNeedsPhoto: "ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံကို အရင် ပို့ပါ။",
  legReturnOdoInvalid: "ပြန်ရောက် odometer ဂဏန်းကို ကိန်းပြည့် ကီလိုမီတာဖြင့် ရိုက်ထည့်ပါ။",
  legReturnCancelled: "ကားအဟောင်း ပြန်လွှတ်မှုကို ပယ်ဖျက်ပြီးပါပြီ။",
  legReturnFailed: "ကားအဟောင်း ပြန်ရောက်မှုကို မှတ်တမ်းတင်၍ မရပါ",
  legReturnStartToast: "ဒက်ရှ်ဘုတ် odometer ဓာတ်ပုံကို ပို့ပါ…",
  ferryCancelButton: "✖️ ပယ်ဖျက်",
  ferryCommandWhileOdoPending: "⚠️ Odometer မှတ်တမ်း မပြီးသေးပါ — ဓာတ်ပုံ + ဂဏန်း ပို့ပါ (ပြီးမှ /ferry)၊ ဒါမှမဟုတ် /cancel",
  ferryNotDriver: "⛔ /ferry ကို ယာဉ်မောင်း အကောင့်သာ အသုံးပြုနိုင်သည်",
  ferryAskPhoto: "Vehicle {vehicleNo} ကို ရွေးလိုက်ပါပြီ။ Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ",
  ferryAskNumber: "🔢 ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · /cancel ဖြင့် ပယ်ဖျက်",
  ferryNumberSavedAskPhoto: "ဂဏန်း {km} မှတ်ပြီးပါပြီ — ဓာတ်ပုံအသစ် ရိုက်ပြီး ပို့ပါ",
  ferryAskReturnPhoto: "📷 {vehicleNo} ရဲ့ End Odometer ဓာတ်ပုံ/ဂဏန်း ပို့ပါ",
  ferryAskReturnNumber: "🔢 {vehicleNo} ရဲ့ End Odometer ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · /cancel ဖြင့် ပယ်ဖျက်ပါ",
  ferryNoCars: "🚫 ယခု အားနေသော ကား မရှိပါ — Administration ကို အကြောင်းကြားပါ",
  ferryCancelAfterStart: "ℹ️ ဖယ်ရီ စတင်မှု ပြီးစီးထားပြီ — ရုံးပြန်ရောက် ဓာတ်ပုံ သို့မဟုတ် ဂဏန်းကို ပြန်ပို့ပါ။ မှားယွင်းမှုရှိပါက Administration ကို အကြောင်းကြားပါ",
  ferryPickCar: "🚐 <b>ကား ရွေးပါ</b>",
  ferryDriverBlocked: "⛔ {name} — ခွင့်ယူထားသူ / ပိတ်ထားသူ ဖြစ်နေသဖြင့် ဖယ်ရီ ခရီး မစနိုင်ပါ",
  ferryStartNumberMissing: "🔢 Start ဂဏန်း မရောက်သေးပါ — ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · ပြီးမှ ရုံးပြန်လာချိန် ဓာတ်ပုံ ပို့ပါ",
  ferryCancelled: "🚫 ဖယ်ရီ ခရီးစဉ် ပယ်ဖျက်ပြီး — {vehicleNo}",
  ferryReturnHead: "🏁 ရုံးပြန်ရောက် — {vehicleNo}",
  ferryLongOpen: "⏱ {hours} နာရီကြာ ထွက်ခွာနေသည်",
  ferryReturnDone: "✅ Vehicle {vehicleNo} အတွက် Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} <b>Start</b> <b>{from}</b> → <b>End</b> <b>{to}</b> km{kmPart}{timePart}",
  ferryReturnNewTrip: "ခရီးအသစ် စဖို့ /ferry ရိုက်ပါ",
  ferryStartDone: "✅ မှတ်တမ်းတင်ပြီး — {vehicleNo} · ထွက်ခွာ {km} km\nရုံးပြန်ရောက်ရင် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ (/ferry ထပ်ရိုက်ဖို့ မလို)",
  ferryError: "⛔ {reason}",
  ferryLiveCarBlock: "ကားခရီးစဉ် {doc} ({vehicleNo}) မပြီးသေးပါ — {doc} အတွက် Back at Office ကို နှိပ်ပြီး odometer ဓာတ်ပုံနှင့် ပြန်ရောက် ဂဏန်းကို အရင် ပို့ပါ။ ပြီးမှ /ferry ထပ်ရိုက်ပါ။",
  ferryCarHeldBlock: "ကားခရီးစဉ် {doc} ({vehicleNo}) ကို သင့်အတွက် သတ်မှတ်ထားဆဲဖြစ်ပါသည် — Administration က ထို assignment ကို ဖြတ်တောက် သို့မဟုတ် ပြောင်းလဲပြီးမှ /ferry ဖြင့် ဖယ်ရီခရီး စနိုင်ပါသည်။",
  ferryOldLegBlock: "ကားအဟောင်းကို ရုံးသို့ ပြန်ပို့ရန် ကျန်နေပါသည် — Back at Office ကို အရင် မှတ်တမ်းတင်ပြီးမှ /ferry စနိုင်ပါသည်။",
  ferryOpenTripBlock: "သင့်တွင် မပိတ်ရသေးသော ဖယ်ရီခရီးစဉ် ရှိပါသည် — ရုံးပြန်ရောက်မှတ်တမ်း သို့မဟုတ် ပယ်ဖျက်ပြီးမှ အသစ်စနိုင်ပါသည်။",
  ferryLatePhotoAttached: "✅ ပြန်ရောက် odometer ဓာတ်ပုံကို ခရီးစဉ်မှတ်တမ်းတွင် ထည့်သွင်းပြီး — {vehicleNo} ({km} km)\nမှတ်တမ်းတင်ထားသော ဂဏန်းနှင့် ခရီးစဉ်အခြေအနေကို မပြောင်းလဲပါ။",
  ferryLatePhotoExpired: "⚠️ ရုံးပြန်ရောက် ဓာတ်ပုံ ထည့်ရန် အချိန် ({minutes} မိနစ်) ကျော်သွားပါပြီ — Administration ကို အကြောင်းကြားပါ။",
  ferryLatePhotoAlready: "ℹ️ ဤခရီးစဉ်အတွက် ပြန်ရောက် odometer ဓာတ်ပုံ ရှိပြီးဖြစ်ပါသည် — ထပ်ထည့်ခြင်း မပြုပါ။",
  ferryLatePhotoSamePhoto: "⚠️ ပို့လိုက်သော ဓာတ်ပုံသည် စထွက်ချိန် odometer ဓာတ်ပုံနှင့် တူနေပါသည် — ပြန်ရောက် odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။",
  ferryLatePhotoNoMatch: "⚠️ ရုံးပြန်ရောက် ဓာတ်ပုံ ထည့်ရန် ကိုက်ညီသော ဖယ်ရီခရီးစဉ် မတွေ့ပါ — /ferry ဖြင့် စစ်ဆေးပါ သို့မဟုတ် Administration ကို အကြောင်းကြားပါ။",
  reminderStaleCarReturn: "⏰ ကားခရီးစဉ် {doc} သည် ပြန်ရောက်ရန် သတ်မှတ်ချိန် ကျော်လွန်နေပါသည် — Back at Office ကို နှိပ်ပြီး odometer ဓာတ်ပုံနှင့် ပြန်ရောက် ဂဏန်း ပို့ပါ။ မရပါက Administration ကို အကြောင်းကြားပါ။",
  ferryRejectedOdoNudge: "⏳ <b>သတိပေးချက် — {vehicleNo}</b>\nသင့် odometer ဂဏန်း {km} ကို လက်မခံရပါ — {reason}။\nဒါကြောင့် ဖယ်ရီ ခရီးစဉ်ရဲ့ ဂဏန်း မမှတ်ရသေးပါ။\n\nမှန်သော ဂဏန်းကို ဒီ chat ထဲ ရိုက်ထည့်ပါ (ဓာတ်ပုံ ထပ်ပို့ရန် မလို)။\n(မလုပ်တော့ရင် /cancel — Administration က ဆက်လုပ်နိုင်ပါတယ်)",
  ferryNudgeOpen: "⏳ ဖယ်ရီ ခရီးစဉ် မပြီးသေးပါ — {what}။ ဆက်ပို့ပါ သို့မဟုတ် /cancel ဖြင့် ပယ်ဖျက်ပါ။",
  ferryNudgeReturn: "🏁 {vehicleNo} ဖြင့် ထွက်ထားတာ {hours} နာရီ ရှိပါပြီ — ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ (/ferry ထပ်ရိုက်ဖို့ မလို)။\nမရှိရင် /ferry ရိုက်ပြီး ✖️ cancel နှိပ်ပါ — {autoReleaseTime} (Yangon) နေ့စဉ် cutoff မှာ မနေ့က စတဲ့ OPEN trip ကို အလိုအလျောက် cancel လုပ်ပြီး Admin ကို အကြောင်းကြားမယ်။",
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
  carWrongVehicleAdminTitle: "⚠️ {driverName} reported wrong vehicle — {doc}",
  carWrongVehicleAdminBody: "Driver tapped No at the Ready vehicle confirm for {vehicleNo} ({vehicleModel}). Reassign the correct vehicle before recording odometer.",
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
  odoStageStart: "စထွက်ချိန်",
  odoStageEnd: "ပြန်ရောက်ချိန်",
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
  noShowWaitDriverTitle: "⏳ <b>Administration က ဆက်စောင့်ပါ — {doc}</b>",
  noShowWaitDriverBody: "Requester ရောက်လာမလား နောက်ထပ် <b>{minutes} မိနစ်</b> ({until} အထိ) စောင့်ပါ။\n<i>Requester ရောက်လာရင် အောက်က ခလုတ် နှိပ်ပါ။</i>",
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
  ferryAutoReleasedDriver: "⏱️ Ferry Trip အလိုအလျောက် Cancel ဖြစ်ကြောင်း\nယာဉ်: {vehicleNo}\nTrip ထွက်ခဲ့သည့်ရက်: {startedDate} (Ferry)\nCancel ဖြစ်သည့်အချိန်: {releasedDate}၊ {autoReleaseTime} (Yangon) cutoff\nလက်ရှိအခြေအနေ: ကားနှင့် ယာဉ်မောင်း AVAILABLE ဖြစ်ပါပြီ။\n⚠️ ဆောင်ရွက်ရန်: End odometer မဖြည့်ရသေးပါသဖြင့် Administration ကို ဆက်သွယ်၍ ဖြည့်ပေးပါရန်။",
  ferryAutoReleasedAdmin: "⏱ <b>Ferry auto-released — {vehicleNo}</b>\nDriver: {driverName}\nStarted: {startedAt} ({hours} h)\nCutoff: {autoReleaseTime} Yangon (previous-day OPEN trip)\nEnd odometer/photo: missing\nTrip auto-cancelled; vehicle and driver released.",
  ferryAdminAutoCompleted: "✅ Ferry trip ကို Administration က ပြန်ဖြည့်ပြီးပါပြီ — {vehicleNo} · {startKm} → {endKm} km\n{note}",
  ferryAutoReleasedFollowUp: "⏱ {vehicleNo} ရဲ့ ferry trip ကို {autoReleaseTime} (Yangon) cutoff မှာ အလိုအလျောက် cancel လုပ်ပြီးသားဖြစ်ပါတယ်။ End odometer ကို Administration က ပြန်ဖြည့်ပေးပါမယ် — ထပ်မံပို့ရန် မလိုပါ။",
  ferryWhatNumberOnly: "ဂဏန်း (km) သာ ကျန်သည်",
  ferryWhatPhotoAndNumber: "odometer ဓာတ်ပုံနှင့် ဂဏန်း ကျန်သည်",
  ferryRejectedReasonFallback: "ဂဏန်း မမှန်ပါ",
  ferrySummaryFooter: "<i>မော်တာကားစာရင်း (ferry) အတွက် ဒီစာမှာ နေ့စဉ် အနှစ်ချုပ် ပို့ပါသည် — အသေးစိတ်ကို Fleet → Ferry trips မှာ ကြည့်ပါ။</i>",
  ferryReturnPhotoMissing: "(ပြန်ရောက် odometer ဓာတ်ပုံ မရှိပါ — ပြန်ရောက် odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ပြန်ပို့ပါ)",
  ferryReturnPhotoSamePhoto: "(ပြန်ရောက် odometer ဓာတ်ပုံသည် အရင်ပုံနှင့် တူနေသဖြင့် လက်မခံပါ — ပြန်ရောက် odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ပြန်ပို့ပါ)",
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
  requestT30Title: "⏳ <b>ခရီးစဉ် ၃၀ မိနစ် အတွင်း ပြီးဆုံးမည် — {doc}</b>",
  requestT30Body: "🕒 ခန့်မှန်း ပြန်ရောက်ချိန်: <b>{eta}</b>\n⏰ နောက်ကျမည်ဆိုရင် အောက်က ခလုတ် နှိပ်ပြီး အချိန်ရွှေ့ပါ။",
  requesterOverdueTitle: "🚨 <b>ကား ပြန်ရောက်ချိန် ကျော်နေပြီ — {doc}</b>",
  requesterOverdueBody: "🕒 ခန့်မှန်း ပြန်ရောက်ချိန်: <b>{eta}</b>\n⏱ {mins} မိနစ် ကျော်နေပါပြီ။\n⏰ နောက်ကျမည်ဆိုရင် အောက်က ခလုတ် နှိပ်ပါ။",
  waitCapReachedText: "⏰ စောင့်ချိန် စုစုပေါင်း ၁၂၀ မိနစ် ပြည့်သွားပါပြီ — ထပ်တိုးရန် Administration ထံ ခွင့်ပြုချက် တောင်းပါ။",
  adminWaitCapTitle: "🚨 <b>Requester wait cap ပြည့်သွားပြီ — {doc}</b>",
  adminWaitCapBody: "Requester က ၁၂၀ မိနစ် cap ကျော် နောက်ထပ် {minutes} မိနစ် စောင့်ခိုင်းပါတယ်။\nခွင့်ပြုရန် reason ထည့်ပြီး အတည်ပြုပါ (audit မှတ်မည်)။",
  adminWaitCapButton: "✅ +{minutes} မိနစ်",
  adminWaitReasonPrompt: "✏️ {doc} — {minutes} မိနစ် ထပ်တိုးရန် reason ကို ရေးပါ (မလုပ်တော့ရင် /cancel):",
  adminWaitExtendedText: "✅ <b>Requester wait ထပ်တိုးပြီး — {doc}</b>\n⏰ +{minutes} မိနစ် · {until} အထိ\n📝 {reason}",
  adminWaitExtendedBody: "{reason} (until {until}).",
  etaClashAdminBody: "Requester asked to extend until {eta}, but it clashes with ({doc}). Administration must confirm (POST requester-eta/confirm-clash) with a reason.",
  reminderWindowEndingDriver: "⏳ <b>အချိန်ကုန်တော့မည် — {doc}</b>\nခရီးစဉ်အတွက် ယူထားသော အချိန် (booking window) သည် {when} မှာ ကုန်ဆုံးပါမယ်။\n\nအချိန်မီ ပြန်ရောက်နိုင်မှာလား?\n• ရောက်နိုင်တယ် — ပြန်ရောက်တာနဲ့ သင့်အတွက် သတ်မှတ်ထားတဲ့ ခရီးစဉ်ပေါ်က <b>\"🏁 Back at Office\"</b> ကို နှိပ်ပြီး ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ။\n• နောက်ကျမယ် — <b>\"⏰ နောက်ကျ\"</b> ကို နှိပ်ပြီး ပြန်ရောက်နိုင်မယ့် အချိန်အသစ်ကို အသိပေးပါ၊ ဒါမှ Administration က ကား အပြင်မှာ ရှိနေတုန်းဆိုတာ သိပါမယ်။",
  reminderWindowEndingDriverTitle: "⏳ ခရီးစဉ် အချိန်ကုန်တော့မည် — {doc}",
  reminderWindowEndingDriverBody: "ခရီးစဉ်အတွက် ယူထားသော အချိန် (booking window) သည် {when} မှာ ကုန်ဆုံးပါမယ်။ အချိန်မီ ပြန်ရောက်နိုင်မှာလား? နောက်ကျမယ်ဆိုရင် ⏰ နောက်ကျ ကို နှိပ်ပြီး အသိပေးပါ။",
  reminderWindowEndingAdminTitle: "⏳ ခရီးစဉ် အချိန်ကုန်တော့မည် — {doc}",
  reminderWindowEndingAdminBody: "ခရီးစဉ်အတွက် ယူထားသော အချိန် (booking window) သည် {when} မှာ ကုန်ဆုံးပါမယ်။ နောက်ကျမည်ဆိုရင် Administration ကို အသိပေးပါ။",
  etaFooterNote: "<i>⏰ ETA သည် ကား ပြန်ရောက်မည့် ခန့်မှန်းချိန် — Back at Office နှိပ်ပါက အလိုအလျောက် ပျက်ပြယ်မည်။</i>",
  reminderOverdueDriver: "🏁 <b>အချိန်ကျော်နေသည် — {doc}</b>\nခရီးစဉ်အတွက် ယူထားသော အချိန်သည် {when} မှာ ကုန်ဆုံးခဲ့ပြီး ({mins} မိနစ် ကြာပြီ) ခရီးစဉ် မပိတ်ရသေးပါ။\nကား {vehicleNo} ကို ဆက်လက် သိမ်းထားဆဲ ဖြစ်ပါတယ်။\n\nရုံးပြန်ရောက်ပြီဆိုရင် သင့် assignment message ပေါ်က <b>\"🏁 Back at Office\"</b> ကို နှိပ်ပါ — ကား ချက်ချင်း ပြန်လွတ်ပါမယ်။",
  // --- phase 4: shared bits for /car and /meeting forms ---
  notLinkedAccount: "❌ Your Telegram is not linked to an AMS account.",
  btnSubmit: "✅ Submit",
  btnCancel: "❌ Cancel",
  toastExtraShown: "ထပ်ဖြည့်ရန် ပြလိုက်ပါပြီ",
  toastExtraHidden: "ဖျောက်လိုက်ပါပြီ",
  toastNotAuthorized: "Not authorized",
  dayToday: "ယနေ့",
  dayTomorrow: "မနက်ဖြန်",
  // --- phase 4: /car command ---
  carHelpCard: "📖 <b>ကားတောင်းခံမှု — အသုံးပြုနည်း အမြန်လမ်းညွှန်</b>\n\n<b>/car</b> — ကားတောင်းခံမှု အသစ်\n<b>/meeting</b> — အစည်းအဝေး တောင်းခံမှု အသစ် (ခေါင်းစဉ် / စတင်ချိန် / တက်ရောက်သူ)\n• ↩️ <b>ရုံးချုပ်ပြန်</b> — လက်ရှိနေရာကနေ ရုံးချုပ်ပြန် (အမြန်)\n  ဥပမာ — <b>\"4:00 PM / 2 / Fortune Office\"</b> (အချိန် / လိုက်ပါသူ / နေရာ)\n• 🆕 <b>အသစ်တောင်းခံမယ်</b> — ခရီးအသစ် (ပုံမှန် form)\n  ရိုးရိုးရေးလည်းရ — \"မန္တလေး\" (နေရာ) · \"5/10 09:00\" (အချိန်) · \"full day\"\n\n<b>/mytrips</b> — ကျွန်ုပ်၏ ခရီးများ ကြည့်ရန် + [❌ ပယ်ဖျက်]\n  (ပယ်ဖျက်ရန် ခလုတ်ကို နှစ်ချက်နှိပ်)\n\n<i>အခြား — /help ဒီ card ကို ပြန်ပြမယ်</i>",
  carNoTrips: "🎉 လက်ရှိ တောင်းခံထားတဲ့ ခရီး မရှိပါ။ (No open car requests — send /car to make one.)",
  carTripStatusPending: "⏳ ခွင့်ပြုချက် စောင့်နေ",
  carTripStatusApproved: "✅ အတည်ဖြစ် — ကား စောင့်နေ",
  carTripStatusInProgress: "🚗 ခရီးဆက်နေ/လာချိန်",
  carTripsCancelButton: "❌ {docNumber} ပယ်ဖျက်",
  carCancelConfirm: "❓ {doc} ကို ပယ်ဖျက်မှာလား? — အတည်ပြုရန် ထပ်နှိပ်ပါ",
  carCancelDone: "❌ ပယ်ဖျက်လိုက်ပါပြီ — {doc} · {stamp}",
  carCancelDoneToast: "ပယ်ဖျက်ပြီးပါပြီ",
  carCancelFailed: "⚠️ ပယ်ဖျက်မရပါ — {error}",
  carCancelFailedToast: "Could not cancel",
  carCancelCannot: "Cannot cancel from {status}",
  carCancelNotYours: "Not your request",
  carShiftConfirm: "❓ {doc} ကို +{minutes} မိနစ် ရွှေ့မှာလား? — ထပ်နှိပ်ပါ",
  carShiftDone: "အချိန် +{minutes} မိနစ် ရွှေ့ပြီးပါပြီ — requester ကို အသိပေးလိုက်ပါပြီ",
  carToastStaleCard: "⚠️ ဒီကဒ်က ဟောင်းသွားပါပြီ — အသစ်ဆုံး ကားတောင်းခံမှု ကဒ်ကို သုံးပါ (သို့) /car ပြန်ရိုက်ပါ",
  carToastExpired: "Expired — send /car again",
  carFormExpired: "⌛ ကားတောင်းခံမှု form က အချိန်ကုန်သွားပါပြီ — /car ကို ပြန်ရိုက်ပါ။ (The form expired — send /car again.)",
  carCancelledText: "↩️ ကားတောင်းခံမှု ပယ်ဖျက်လိုက်ပါပြီ။ (Request cancelled — nothing was submitted.)",
  carCancelToast: "ပယ်ဖျက်လိုက်ပါသည်",
  carCancelAlreadyToast: "ပယ်ဖျက်ပြီးသား — /car ဖြင့် အသစ် တောင်းနိုင်ပါသည်",
  carUnknownFields: "❓ မသိပါသော အကွက်များ — {keys}\nအကွက်အမည် ရှေ့တွင် ထည့်ရေးပါ — ဥပမာ <b>သွားမယ့်နေရာ:</b> မန္တလေး\nရိုးရိုးရေးလည်းရ — \"မန္တလေး\" (နေရာ) / \"5/10 09:00\" (အချိန်)\n{fields}",
  carWarnDateUnknown: "⚠️ {field} နားမလည်ပါ — ရက်စွဲပုံစံ ဥပမာ <b>2026-10-05 08:30</b> (ဒါမှမဟုတ် 5/10 08:30)",
  carWarnPax: "⚠️ လိုက်ပါသူ အရေအတွက် မမှန်ပါ — 1 မှ 60 အတွင်း ဂဏန်းဖြင့် ရေးပါ",
  carReqDestination: "❌ သွားမယ့်နေရာ (Destination) လိုအပ်ပါသည်",
  carReqStart: "❌ ထွက်မယ့်အချိန် (Start) — ဥပမာ 2026-09-28 08:30 ဒါမှမဟုတ် 5/10 09:00",
  carReqEnd: "❌ ပြန်ရောက်မည့်အချိန် (End) — Custom slot အတွက် လိုအပ်ပါသည်",
  carReqPast: "❌ ပြီးသွားပြီဖြစ်တဲ့ အချိန်ဖြစ်နေပါသည် — အခုအချိန်မှစ၍ ရွေးပါ",
  carToastNeedMore: "ဖြည့်စွက်ရန် လိုအပ်သေးသည်",
  carToastSubmitting: "ပို့နေဆဲပါ — ခဏစောင့်ပါ",
  carToastSubmitted: "တောင်းခံလိုက်ပါပြီ",
  carSubmittedText: "✅ တောင်းခံလိုက်ပါပြီ — <b>{doc}</b> — ခွင့်ပြုချက် စောင့်နေပါသည်။\n(Submitted — waiting for approval.)",
  carToastSubmitFailed: "မအောင်မြင်ပါ — စစ်ကြည့်ပါ",
  carSubmitError: "⚠️ {error}",
  carToastNewForm: "ပုံမှန် ကားတောင်းခံမှု ဖောင် ဖွင့်လိုက်ပါပြီ",
  carToastReturnReady: "ပြန်တောင်းခံမှု အသင့် — ဥပမာ \"1:30 PM / 3 / Fortune Office\" ရေးပါ",
  carToastSlotUpdated: "Slot updated",
  carToastBadDay: "ဒီရက်ကို ရွေးလို့မရပါ — ဒီနေ့မှ ရက်သတ္တပတ်အတွင်း ရွေးပါ",
  carToastNoPax: "လိုက်ပါသူ အရေအတွက် မမှန်ပါ",
  carToastPax: "လိုက်ပါသူ: {n}",
  carToastStart: "Start: {label}",
  carDayToast: "ရက်: {day}",
  carWarnPastTime: "⚠️ ကုန်သွားတဲ့အချိန်ဖြစ်နေပါသည် — လက်ရှိအချိန်နောက်ပိုင်း ရွေးပါ",
  carWarnAfterClose: "⚠️ ၁၇:၃၀ ကျော်အချိန်ဖြစ်နေပါသည် — ရုံးချိန် ကုန်ပါပြီ",
  carCardTitle: "🚗 <b>ကားတောင်းခံမှု — New car request</b>",
  carReturnWizardTitle: "🚗 <b>ရုံးချုပ်ပြန် — Return to Head Office</b>",
  carCardDestinationSet: "✅ သွားမယ့်နေရာ: {destination}",
  carCardDestinationAsk: "1️⃣ သွားမယ့်နေရာ — ဒီ chat မှာ ရေးပါ (ဥပမာ မန္တလေး)",
  carCardPickupSet: "✅ တက်မည့်နေရာ (Pickup): {pickup}",
  carCardPickupAsk: "2️⃣ တက်မည့်နေရာ (Pickup) — ရေးပါ (ဥပမာ KBZ 7 Mile)",
  carCardDay: "✅ ထွက်မယ့်ရက်: {day}",
  carCardTime: "✅ ထွက်မယ့်အချိန်: {time}",
  carCardEnd: "✅ ပြန်ရောက်မည့်အချိန်: {end}",
  carWizardDatePrompt: "1️⃣ ထွက်မယ့်ရက် — အောက်က ရွေးပါ",
  carWizardStartPrompt: "2️⃣ ထွက်မယ့်အချိန် (Start) — အောက်က ရွေးပါ",
  carWizardEndPrompt: "3️⃣ ပြန်ရောက်မည့်အချိန် (End) — အောက်က ရွေးပါ",
  carWizardPaxPrompt: "4️⃣ လိုက်ပါသူ — အောက်က ရွေးပါ",
  carWizardReadyPrompt: "✅ အားလုံးပြည့်ပါပြီ — Submit နှိပ်ပါ",
  carBtnUndo: "↩️ Undo",
  carBtnChangeEta: "✏️ ပြန်ရောက်ချိန် ပြောင်းမယ်",
  carToastUndone: "↩️ နောက်ပြန်လိုက်ပါပြီ",
  carToastNothingToUndo: "မပြင်စရာ မရှိတော့ပါ",
  carToastEnd: "ပြန်ရောက်ချိန်: {end}",
  carWarnStartTooLate: "⚠️ ဒီအချိန်မှစရင် ပြန်ရောက်ချိန် မရွေးနိုင်တော့ပါ — ၁၅:၃၀ အထိ ရွေးပါ",
  carReqPax: "❌ လိုက်ပါသူ (Passenger) လိုအပ်ပါသည်",
  carCardTimeInvalid: "❌ ထွက်မယ့်အချိန်: (မမှန်ပါ)",
  carCardDateTimeAsk: "3️⃣ ထွက်မယ့်ရက် / အချိန် — အောက်က ခလုတ်နှိပ်ပါ",
  carCardPax: "✅ လိုက်ပါသူ: {pax}",
  carCardPurpose: "✅ ရည်ရွယ်ချက်: {purpose}",
  carCardNotes: "✅ မှတ်ချက်: {notes}",
  carCardEtaCustomOk: "⏰ ပြန်ရောက်ချိန်: {end}",
  carCardEtaCustomAsk: "⏰ ပြန်ရောက်ချိန် လိုအပ် (Custom)",
  carCardEtaHintHalf: "⏰ ပြန်ရောက်ချိန် — Company Time Table အတိုင်း",
  carCardEtaHintFull: "⏰ ပြန်ရောက်ချိန် မထည့်ရင် 17:00",
  carCardHint: "ရိုးရိုးရေးလည်းရ — \"မန္တလေး\" (နေရာ) · \"5/10 09:00\" (အချိန်) · \"Pickup: KBZ 7 Mile\"",
  carCardLateHint: "⏰ ခလုတ်မှာ မပါတဲ့ 15:30 ကျော်အချိန် — \"16:00\" သို့ \"4:15 PM\" ဟု ရေးပါ (17:30 အထိ)",
  carCardQuickHint: "<i>အမြန်စတင် — /car မန္တလေး</i>",
  carChooserTitle: "🚗 <b>ကားတောင်းခံမှု</b> — ဘယ်ဟာ လိုချင်လဲ?",
  carChooserReturn: "↩️ <b>ရုံးချုပ်ပြန်မယ်</b> — လက်ရှိရောက်နေတဲ့နေရာကနေ ရုံးချုပ်ပြန်မယ် (အမြန် form)",
  carChooserNew: "🆕 <b>အသစ်တောင်းခံမယ်</b> — ခရီးအသစ်အတွက် ပုံမှန် form",
  carBtnReturn: "↩️ ရုံးချုပ်ပြန်",
  carBtnNew: "🆕 အသစ်တောင်းခံမယ်",
  carReturnTitle: "🚗 <b>ရုံးချုပ် ပြန်တောင်းခံမှု</b> — Return to Head Office",
  carReturnTime: "✅ ကားလာခေါ်မယ့်အချိန်: {start}{dayLabel}",
  carReturnTimeInvalid: "❌ ကားလာခေါ်မယ့်အချိန်: (မမှန်ပါ)",
  carReturnTimeAsk: "1️⃣ ကားလာခေါ်မယ့်အချိန် — အောက်က ခလုတ်နှိပ် / ရေးပါ",
  carReturnPickup: "✅ ကားလာခေါ်ရမဲ့နေရာ: {pickup}",
  carReturnPickupAsk: "2️⃣ ကားလာခေါ်ရမဲ့နေရာ — ရေးပါ (ဥပမာ Fortune Office)",
  carReturnPickupAutoNote: "⚠️ အရင် Trip (\"{last}\") မှ အလိုအလျောက် ထည့်ထားသည်။\nပြန်တက်မည့်နေရာ ပြောင်းရင် \"Pickup: နေရာအသစ်\" ဟု ရိုက်ပြောင်းပါ။",
  carReturnPax: "✅ လိုက်ပါသူ: {pax}",
  carReturnEta: "• ကား ပြန်ရနိုင်မည့်အချိန် (ETA): {eta}",
  carReturnWriteHint: "ရေးရန် — <b>\"4:00 PM / 2 / Fortune Office\"</b> (အချိန် / လိုက်ပါသူ / နေရာ)",
  carDaySuffixToday: " (ဒီနေ့)",
  carDaySuffixTomorrow: " (မနက်ဖြန်)",
  // --- phase 4: /meeting command ---
  meetFormExpired: "⌛ Meeting request form expired — send /meeting again.",
  meetCancelledText: "↩️ Meeting request cancelled — nothing was submitted.",
  meetToastExpired: "Expired — send /meeting again",
  meetUnknownFields: "❓ မသိပါသော အကွက်များ — {keys}\nအကွက် အမည်ရှေ့မှာ ထည့်ရေးပါ — ဥပမာ <b>ခေါင်းစဉ်:</b> Weekly sync\nရိုးရိုးရေးလည်းရ — \"Weekly sync\" (ခေါင်းစဉ်) / \"5/10 09:00\" (အချိန်)\n{fields}",
  meetWarnDateUnknown: "⚠️ {field} နားမလည်ပါ — ဥပမာ <b>2026-12-12 09:00</b> (ဒါမှမဟုတ် 12/12 09:00)",
  meetWarnAttendees: "⚠️ တက်ရောက်သူ အရေအတွက် မမှန်ပါ — 1 မှ 9999 အတွင်း ဂဏန်းဖြင့် ရေးပါ",
  meetWarnType: "⚠️ Meeting type — INTERNAL (အတွင်း) / EXTERNAL (အပြင်) ထဲက ရွေးပါ",
  meetStaleCard: "⚠️ ဒီကဒ်က ဟောင်းသွားပါပြီ — အသစ်ဆုံး meeting ကဒ်ကို သုံးပါ (သို့) /meeting ပြန်ရိုက်ပါ",
  meetToastStart: "Start: {label}",
  meetToastEnd: "End: {label}",
  meetToastType: "Meeting type: {type}",
  meetToastItOn: "IT assist: on",
  meetToastItOff: "IT assist: off",
  meetToastDriverOn: "Reserved driver: on",
  meetToastDriverOff: "Reserved driver: off",
  meetToastCancelDone: "ပယ်ဖျက်လိုက်ပါသည်",
  meetToastUnknownButton: "Unknown button",
  meetReqTitle: "❌ ခေါင်းစဉ် (Title) လိုအပ်ပါသည် — အနည်းဆုံး စာလုံး 3 လုံး",
  meetReqStart: "❌ စတင်ချိန် (Start) — ဥပမာ 2026-12-12 09:00 ဒါမှမဟုတ် 12/12 09:00",
  meetReqEndUnknown: "❌ ပြီးဆုံးချိန် (End) နားမလည်ပါ",
  meetReqEndAfterStart: "❌ ပြီးဆုံးချိန် (End) သည် စတင်ချိန် (Start) နောက်မှာ ဖြစ်ရမည်",
  meetToastNeedMore: "ဖြည့်စွက်ရန် လိုအပ်သေးသည်",
  meetToastSubmitting: "ပို့နေဆဲပါ — ခဏစောင့်ပါ",
  meetToastSubmitted: "တောင်းခံလိုက်ပါပြီ",
  meetSubmittedText: "✅ တောင်းခံလိုက်ပါပြီ — <b>{doc}</b> — ခွင့်ပြုချက် စောင့်နေပါသည်။\n(Submitted — waiting for approval.)",
  meetToastSubmitFailed: "မအောင်မြင်ပါ — စစ်ကြည့်ပါ",
  meetSubmitError: "⚠️ {error}",
  meetCardTitle: "📅 <b>အစည်းအဝေး တောင်းခံမှု — New meeting request</b>",
  meetCardTitleSet: "✅ ခေါင်းစဉ်: {title}",
  meetCardTitleAsk: "✏️ ခေါင်းစဉ် — ဒီ chat မှာ ရေးပါ (ဥပမာ Weekly progress review)",
  meetCardDateSet: "✅ ရက်စွဲ: {date}",
  meetWizardDatePrompt: "1️⃣ ရက်စွဲ — အောက်က ရွေးပါ",
  meetWizardStartPrompt: "2️⃣ စတင်ချိန် — အောက်က ရွေးပါ",
  meetWizardEndPrompt: "3️⃣ ပြီးဆုံးချိန် — အောက်က ရွေးပါ",
  meetWizardAttendeesPrompt: "4️⃣ တက်ရောက်သူ — အောက်က ရွေးပါ (1–10)",
  meetWizardReadyPrompt: "✅ အားလုံးပြည့်စုံပါပြီ — Submit နှိပ်ပါ",
  meetWizardBadChoice: "⚠️ ဒီရွေးချယ်မှုက မရတော့ပါ — ပြန်ရွေးပါ",
  meetToastDate: "ရက်စွဲ: {date}",
  meetToastAttendees: "တက်ရောက်သူ: {n}",
  meetToastUndone: "↩️ နောက်ပြန်လိုက်ပါပြီ",
  meetToastNothingToUndo: "မပြင်စရာ မရှိတော့ပါ",
  meetCardStartSet: "✅ စတင်ချိန်: {start}",
  meetCardStartInvalid: "❌ စတင်ချိန်: (မမှန်ပါ)",
  meetCardStartAsk: "2️⃣ စတင်ချိန် — အောက်က ခလုတ်နှိပ် / ရေးပါ (ဥပမာ 12/12 09:00)",
  meetCardEndSet: "✅ ပြီးဆုံးချိန်: {end}",
  meetCardEndInvalid: "❌ ပြီးဆုံးချိန်: (မမှန်ပါ)",
  meetCardEndAsk: "• ပြီးဆုံးချိန်: — (မထည့်ရင် စတင်ချိန် +1 နာရီ)",
  meetCardTypeLine: "• အမျိုးအစား: {type} · တက်ရောက်သူ: {attendees}",
  meetTypeExternal: "External (အပြင်)",
  meetTypeInternal: "Internal (အတွင်း)",
  meetOptNamesOn: "✅ တက်ရောက်သူများ: {value}",
  meetOptNamesOff: "➖ တက်ရောက်သူများ: —",
  meetOptItOn: "✅ IT assist: လိုအပ်",
  meetOptItOff: "➖ IT assist: —",
  meetOptDriverOn: "✅ Reserved driver: လိုအပ်",
  meetOptDriverOff: "➖ Reserved driver: —",
  meetOptServicesOn: "✅ ဧည့်ခံရန်: {value}",
  meetOptServicesOff: "➖ ဧည့်ခံရန်: —",
  meetOptExternalOn: "✅ ပြင်ပကုမ္ပဏီ: {value}",
  meetOptExternalOff: "➖ ပြင်ပကုမ္ပဏီ: —",
  meetOptNotesOn: "✅ မှတ်ချက်: {value}",
  meetOptNotesOff: "➖ မှတ်ချက် / Agenda: —",
  meetExtraHint: "➕ တက်ရောက်သူများ / IT / Driver / ဧည့်ခံရန် / မှတ်ချက် ထပ်ဖြည့်ချင်ရင် — အောက်က [➕ ထပ်ဖြည့်မယ်] နှိပ်ပါ",
  meetCardHint: "ရိုးရိုးရေးလည်းရ — \"Weekly sync\" (ခေါင်းစဉ်) · \"12/12 09:00\" (အချိန်) · \"5\" (တက်ရောက်သူ)",
  meetBtnExtraShow: "➕ ထပ်ဖြည့်မယ်",
  meetBtnExtraHide: "➖ ထပ်ဖြည့်ဖျောက်",
  meetBtnTypeExternal: "🌐 External ✓",
  meetBtnTypeInternal: "🏢 Internal ✓",
  meetBtnItOn: "🖥 IT ✓",
  meetBtnItOff: "🖥 IT",
  meetBtnDriverOn: "🚗 Driver ✓",
  meetBtnDriverOff: "🚗 Driver",
  meetBtnUndo: "↩️ Undo",
  vehConfirmText: "🚗 Assigned vehicle: {vehicleNo}\nIs this the car you are using?\nဒီဟာ ပါပြီမလား?",
  vehConfirmYes: "✅ Yes",
  vehConfirmNo: "❌ No",
  vehConfirmWrongVehicle: "⚠️ Please contact Administration to reassign the correct vehicle before recording odometer.",
  toastAlreadyDone: "Already done ✓\nပြီးသွားပါပြီ ✓",
  driverReassignNotice: "🔄 <b>{doc} was reassigned — တာဝန်ပြန်ပြောင်းလိုက်ပါပြီ</b>\nThis trip is no longer yours — the vehicle went to {vehicle}.\nဒီခရီးစဉ်ကို သင်တာဝန်မယူတော့ပါ — ကားကို {vehicle} ဆီ ပြောင်းပေးလိုက်ပါပြီ။\nYou are free for other duties. — အခြား တာဝန်များ ယူနိုင်ပါပြီ။",
  driverTimeChangeNotice: "🕒 <b>{doc} — time changed by Administration — အချိန်ပြောင်းလိုက်ပါပြီ</b>\nNew schedule: {start} → {end}.\nအချိန်အသစ်: {start} → {end}။{note}",
  driverCancelledNotice: "❌ <b>{doc} was cancelled by {who} — ပယ်ဖျက်လိုက်ပါပြီ</b>\nVehicle {vehicle} — no longer needed. — ကား {vehicle} မလိုအပ်တော့ပါ။{reason}",
  driverBindInvalid: "❌ Invalid or expired bind code. Ask Administration for a new code.\n❌ Bind code မမှန် သို့မဟုတ် သက်တမ်းကုန်သွားပါပြီ — Administration ဆီက code အသစ် တောင်းပါ။",
  driverBindExpired: "❌ This bind code has expired. Ask Administration to regenerate it.\n❌ Bind code သက်တမ်းကုန်သွားပါပြီ — Administration ကို code အသစ် ထုတ်ပေးပါ။",
  driverBindInUse: "⚠️ This driver account is already linked to another Telegram chat. Ask Administration to regenerate the code.\n⚠️ ဒီ driver အကောင့်ကို အခြား Telegram chat နဲ့ ချိတ်ထားပြီးဖြစ်နေပါတယ် — Administration ကို code အသစ် ထုတ်ပေးပါ။",
  driverBindLinked: "✅ Linked! You are now registered as driver {name}.\nYou will receive car assignments here.\n✅ ချိတ်ဆက်ပြီးပါပြီ — {name} (driver) အဖြစ် မှတ်ပုံတင်ပြီးပါပြီ။\nကားတာဝန်များကို ဒီ chat မှာ လက်ခံရပါမယ်။",
  meetDriverCard: "<b>🚘 Driver request — {title}</b>\n<b>🚘 ယာဉ်မောင်း တောင်းခံမှု — {title}</b>\n\n📅 {when}\n👥 {attendees} attendees / တက်ရောက်သူ\n👤 Requester: {name}{phone}\n\nHi {driver} — Administration will assign the trip shortly. You may receive the assignment here — tap ✓ Noted when it arrives.\n{driver} — Administration က ခရီးစဉ်ကို မကြာမီ တာဝန်ပေးပါမယ်။ တာဝန်ရောက်လာရင် ဒီ chat မှာ လက်ခံပြီး ✓ Noted ကို နှိပ်ပါ။",
  bindInvalid: "❌ Invalid bind code. Use the code shown in AMS (Profile → Telegram or Fleet → Drivers).\n❌ Bind code မမှန်ပါ — AMS (Profile → Telegram သို့မဟုတ် Fleet → Drivers) မှာ ပြနေတဲ့ code ကို သုံးပါ။",
  userBindInvalid: "❌ Invalid or expired code. Generate a new one in AMS (My Profile → Telegram).\n❌ Code မမှန် သို့မဟုတ် သက်တမ်းကုန်သွားပါပြီ — AMS (My Profile → Telegram) မှာ code အသစ် ထုတ်ယူပါ။",
  userBindExpired: "❌ This code has expired. Generate a new one in AMS (My Profile → Telegram).\n❌ ဒီ code သက်တမ်းကုန်သွားပါပြီ — AMS (My Profile → Telegram) မှာ code အသစ် ထုတ်ယူပါ။",
  userBindInUse: "⚠️ This Telegram account is already linked to user “{name}”. Unbind it there first.\n⚠️ ဒီ Telegram အကောင့်ကို “{name}” user နဲ့ ချိတ်ထားပြီးဖြစ်နေပါတယ် — အရင်ဆုံး အဲဒီမှာ unlink လုပ်ပါ။",
  userBindLinked: "✅ Linked! You will now receive AMS notifications (approvals, assignments, alerts) for {name}.\n✅ ချိတ်ဆက်ပြီးပါပြီ — {name} အတွက် AMS အသိပေးချက်များ (အတည်ပြုချက်များ၊ တာဝန်များ၊ သတိပေးချက်များ) ကို ဒီမှာ လက်ခံရပါမယ်။",
  joinAlreadyLinked: "✅ You are already linked as {name}.\n✅ သင်က {name} အဖြစ် ချိတ်ဆက်ထားပြီးဖြစ်ပါတယ်။",
  joinWelcome: "👋 Welcome! Your request to join AMS notifications has been recorded and is waiting for Administration approval. You will receive a confirmation here once it is approved.\n👋 ကြိုဆိုပါတယ်! AMS အသိပေးချက်များ လက်ခံရရှိရန် တောင်းဆိုချက်ကို မှတ်တမ်းတင်ပြီးပါပြီ — Administration ရဲ့ အတည်ပြုချက်ကို စောင့်နေပါတယ်။ အတည်ပြုပြီးရင် ဒီမှာ အကြောင်းကြားပါမယ်။",
  joinApprovedUser: "✅ Approved! You are now linked to AMS as {name}. Notifications will arrive here.\n✅ အတည်ပြုပြီးပါပြီ! သင် {name} အဖြစ် AMS နဲ့ ချိတ်ဆက်ပြီးပါပြီ။ အသိပေးချက်များကို ဒီမှာ လက်ခံရပါမယ်။",
  joinApprovedDriver: "✅ Approved! You are now linked to AMS as driver {name}. Car assignments will arrive here.\n✅ အတည်ပြုပြီးပါပြီ! သင် driver {name} အဖြစ် AMS နဲ့ ချိတ်ဆက်ပြီးပါပြီ။ ကားတာဝန်များကို ဒီမှာ လက်ခံရပါမယ်။",
  joinRejected: "❌ Your join request was not approved. Contact Administration if you believe this is a mistake — then send /start again.\n❌ သင့် join တောင်းဆိုချက်ကို အတည်မပြုပါ။ မှားတယ်လို့ ထင်ရင် Administration ကို ဆက်သွယ်ပါ — ပြီးရင် /start ကို ပြန်ပို့ပါ။",
  joinReassigned: "ℹ️ This chat is now linked to {name} (previously {prev}).\nℹ️ ဒီ chat ကို အခု {name} နဲ့ ချိတ်ထားပါပြီ (အရင် {prev})။",
  ackNotLinked: "This AMS chat is not linked to a user account",
  ackClosed: "This announcement no longer accepts acknowledgements",
  ackNotTargeted: "This announcement was not addressed to you",
  ackAlready: "✓ Already acknowledged",
  ackButtonDone: "✅ Acknowledged",
  ackThanks: "✓ Acknowledged — thank you, {name}",
  approvalCard: "🆕 <b>New car request — {doc}</b>\n{title}\n👤 {requester}{when}{pastWarn}{dest}{special}{why}",
  approvalBtnApprove: "✅ Approve",
  approvalBtnReject: "❌ Reject",
  approvalShift30: "＋30 မိနစ်",
  approvalShift60: "＋1 နာရီ",
  approvalBtnOpen: "👁 Open in AMS",
  approvalBtnAssignCar: "🚗 Assign Car",
  approvalApprovedCard: "✅ Approved — {doc} · {time} · by {by}{when}",
  approvalIntermediateCard: "✅ Approved at level {level}/{total} — forwarded to the next approver\n{doc} · {by} · {time}{when}",
  approvalIntermediateToast: "Approved at level {level}/{total} — sent to the next approver",
  approvalApprovedToast: "Approved — tap Assign Car next",
  approvalApproveFailedCard: "⚠️ {error}",
  approvalApproveFailedToast: "Could not approve — see message",
  approvalRejectPrompt: "❌ Rejecting <b>{doc}</b> — please type the reason for the requester (or /cancel to abort).",
  approvalRejectPromptToast: "Type the rejection reason",
  approvalRejectExpired: "⌛ The rejection window for {doc} expired — tap ❌ Reject on the request to start again.",
  approvalRejectCancelled: "↩️ Rejection of {doc} cancelled — the request is still waiting for approval.",
  approvalRejectedCard: "❌ Rejected — {doc}\n📝 {reason}\n· by {by} · {time}",
  approvalRejectFailed: "⚠️ Reject failed: {error}\nThe request is unchanged — tap ❌ Reject to try again.",
  approvalOpenToast: "Open AMS in your browser to view details",
  approvalShiftBadRequest: "Bad shift request",
  approvalShiftNoPerm: "⛔ You need the car-assignment permission (cars.assign) to shift the time",
  approvalShiftNotPending: "Not pending anymore",
  approvalShiftStale: "⌛ This card is out of date — the request changed. Showing the current window.",
  odoAutoReadyPrompt: "🚦 Ready အလိုအလျောက် — ဓာတ်ပုံ + ဂဏန်း ရပါပြီ။ အတည်ပြုပြီးရင် Depart နှိပ်ပါ",
  odoAutoNoTrip: "🔢 ဂဏန်း {km} ကို မှတ်ထားပါတယ် — live trip တစ်ခုတည်း မတွေ့ပါ။ Ready/Back ကို နှိပ်ပြီး odometer ဓာတ်ပုံ ပို့ပါ 📷",
  odoDepartNext: "🚗 အတည်ပြုပြီးရင် Depart ကို နှိပ်ပါ — ထွက်ခွာမှု/ETA စတင်မည်",
  nextTripBlockedToast: "⛔ {doc} ခရီးစဉ် မပြီးသေးပါ — {doc} ကို Back at Office အရင်လုပ်ပြီးမှ အခြားခရီးစဉ်ကို ဆက်လုပ်ပါ။",
  odoOtherTripActive: "⛔ ခရီးစဉ် နှစ်ခု တစ်ပြိုင်နက် ရှိနေသလို မျှဝေခရီးစဉ် (shared/convoy) ဖြစ်နေသဖြင့် အလိုအလျောက် မရွေးပါ — {doc} ကို အရင်ပြီးအောင်လုပ်ပါ။",
  carBackTapFirst: "🚗 ခရီးစဉ် {doc} ရှိပါတယ် — Back at Office ကို နှိပ်ပြီး odometer ဓာတ်ပုံနှင့် ဂဏန်း ဆက်ပို့ပါ 📷\n(ယခု ပို့ထားတဲ့ ဓာတ်ပုံ/ဂဏန်းကို သိမ်းထားပြီး Back နှိပ်တာနဲ့ ဆက်သုံးပါမည်)",
  approvalShiftNotFound: "Car request not found",
  approvalShiftFailed: "Shift failed: {error}",
  approvalRequestNotFound: "Request not found",
  approvalRejectNotPending: "Already {status} — nothing to reject",
  assignNoPerm: "⛔ You need the car-assignment permission (cars.assign) to use /assign.",
  assignNoPermission: "⛔ You need the car-assignment permission (cars.assign) to assign a vehicle or driver.",
  assignDriverHasLiveTrip: "⚠️ This driver is still on an open trip ({doc}). Ask them to tap 🏁 Back at Office first — then assign.",
  assignRequestNotFound: "❌ Car request {doc} not found.",
  assignAlreadyActive: "ℹ️ {doc} already has an active assignment. Use the web UI to change it.",
  assignWrongStatus: "⚠️ {doc} is {status} — only APPROVED requests can be assigned.",
  assignWindowEnded: "⌛ {doc} — the trip window ended more than 2 hours ago. It is closed as unserved; ask the requester to submit a new /car request if still needed.",
  assignFailed: "⚠️ Something went wrong — please try again.",
  carMyTripsHeader: "🧳 <b>ကျွန်ုပ်၏ ခရီးများ ({count})</b>",
  assignQueueEmpty: "🎉 No approved car requests are waiting for a vehicle.",
  assignQueueHeader: "📋 <b>Approved — waiting for vehicle ({count})</b>",
  assignQueueItem: "🚗 <b>{doc}</b> — {title}\n👤 {requester}{dest}{when}\n➡️ /assign {doc}",
  assignNotAuthorizedToast: "Not authorized — your Telegram is not linked to an AMS account",
  assignBtnExpired: "This button expired — send /assign <doc number> again",
  assignPickVehicleToast: "Pick a vehicle",
  assignVehicleTitle: "🚗 <b>Assign a vehicle — {doc}</b>",
  assignVehicleNoAvail: "\n\n⚠️ No AVAILABLE vehicles for this window right now — free one up or retry later with <b>/assign {doc}</b>",
  assignHeldNote: "\n\n🏁 <b>Still out — return overdue, close that trip first:</b>\n{vehicles}",
  assignPastWindowWarn: "\n⌛ <b>Window already passed</b> — you are assigning a trip that has already ended.",
  assignPickDriverTitle: "👤 <b>Pick a driver — {doc}</b>",
  assignNoDriverButton: "No driver (car only)",
  assignPickDriverToast: "Now pick a driver",
  assignRequestNotFoundShort: "Request not found",
  assignRequestOrVehicleNotFound: "Request or vehicle not found",
  assignNotAssignable: "Request is {status} — not assignable",
  assignPickDriverLine: "🚗 {doc} · {vehicle} ({brand}) — pick a driver:",
  assignAssignedCard: "✅ Assigned — {doc}{who}\n· by {by} · {time}",
  assignAssignedToast: "Assigned — driver notified",
  assignFailedCard: "⚠️ {error}",
  assignFailedToast: "Assign failed — see message",
  etaNotFoundToast: "Assignment not found",
  etaNotFoundCard: "❌ Assignment not found.",
  etaNotAuthorizedToast: "Not authorized",
  etaInvalidTime: "❌ အချိန်မထောက်ခံပါ — 15:30 သို့မဟုတ် 3:30pm လိုမျိုး ရေးပါ။",
  etaSavedToast: "⏰ ETA saved: {eta}",
  etaSavedCard: "⏰ ETA မွတ်တမ်းတင်ပြီး — {doc}\n🕒 ခန့်မှန်း ပြန်ရောက်ချိန်: {eta}\n· Administration နှင့် တောင်းခံသူ အား အသိပေးလိုက်ပါပြီ",
  tgTestMessage: "✅ AMS test message — Telegram integration is working.",
  tgJoinRequestTitle: "📨 Telegram join request — {who}",
  tgJoinRequestBody: "\"{name}\"{username} sent /start to the bot and is waiting for approval. Open Settings → Telegram Joins to link them to a system user or driver.",
  tgUnlinkNotice: "ℹ️ Your chat has been unlinked from {name} by Administration. Send /start if you want to join again.",
  meetEndHandlerNotReady: "Meeting handler not ready",
  meetEndChatNotLinked: "This Telegram chat is not linked to an AMS account",
  meetEndRequestNotFound: "Meeting request not found",
  meetEndAlreadyEnded: "This meeting has already ended ✓",
  meetEndNotLive: "This meeting is not live right now",
  meetEndNoPermission: "Only the requester or Administration can end this meeting",
  meetEndFailed: "Could not end the meeting",
  meetEndDoneButton: "✅ Meeting ended",
  meetEndToast: "✓ Meeting {doc} ended — room freed",
  openInAmsButton: "Open in AMS",
  announcementCardHeading: "{emoji} <b>{label} — {title}</b>",
  announcementCodeLine: "🏷 {code}",
  announcementAckButton: "✓ Acknowledge",
  announcementAlbumCaption: "🖼 <b>{label} — {title}</b>{codePart}\n{body}",
  announcementUnackedTitle: "{count} still unacked — {title}",
  announcementUnackedBody: "{code} · {priority} · published over 24 h ago\n{count} of {total} have not acknowledged\n{names}",
  driverTimeChangeNote: "\nNote: {note}",
  driverCancelByAdmin: "Administration",
  driverCancelByRequester: "the requester",
  driverCancelReason: "\nReason: {reason}",
  carsCloseAdminNotice: "✅ {doc} closed by Administration — return {km}{dist}",
  ferryStartedTitle: "🚐 Ferry started — {vehicle}",
  ferryStartedBody: "{driver} took {brand} ({vehicle}) at {at} with {km} km. Photo on the trip (Fleet → Ferry trips).",
  meetRoomCard: "<b>📅 Meeting room assigned — {title}</b>\n\n🏢 {room}{location}\n🕐 {when}\n👥 {attendees} attendees\n\n<a href=\"{link}\">📅 Add to calendar</a>",
  meetEndMeetingButton: "🏁 End meeting",
  meetApprovedWaitRoom: "<b>✅ Meeting request approved — {doc}</b>\n\n📝 {title}\n🕐 {when}\n\nAdministration က room ကို စီစဉ်နေပါသည်။ Room သတ်မှတ်ပြီးလျှင် Room Assigned Card ပို့ပေးပါမည်။",
  meetEndReminder: "<b>⏰ Meeting ပြီးဆုံးချိန် 15 မိနစ် ကျန်ပါပြီ — {title}</b>\n\n🏢 {room}\n🕐 End: {when}\n📄 {doc}\n\nExtend လုပ်လိုလျှင် “⏱ Extend time” ကို နှိပ်ပါ။ မဟုတ်လျှင် “🏁 End meeting” ကို နှိပ်ပါ။",
  meetExtendTimeButton: "⏱ Extend time",
  meetExtendCard: "<b>⏱ Extend meeting time — {title}</b>\n\n🏢 {room}\n🕐 Current end: {end}\n📄 {doc}\n\nအချိန်မည်မျှ တိုးမည်ကို ရွေးပါ —",
  meetExtendBtn15: "+15 min",
  meetExtendBtn30: "+30 min",
  meetExtendBtn60: "+1 hour",
  meetExtendBtn120: "+2 hours",
  meetExtendChooseToast: "Choose how long to extend",
  meetExtendNotReady: "Meeting extend handler not ready",
  meetExtendToast: "⏱ Extended to {end}",
  meetExtendedCard: "<b>⏱ Meeting extended — {title}</b>\n\n🏢 {room}\n🕐 New end: {end}\n📄 {doc}\n\nMeeting ဆက်လုပ်နိုင်ပါပြီ။ ပြီးလျှင် “🏁 End meeting” ကို နှိပ်ပါ။",
  meetRsvpJoinButton: "✅ Join",
  meetRsvpBusyButton: "❌ Busy",
  meetRsvpJoinedStamp: "✅ You joined",
  meetRsvpBusyStamp: "❌ You marked busy",
  meetRsvpJoinToast: "✓ Joined: {title}",
  meetRsvpBusyToast: "Marked busy: {title}",
  meetAssignedTitleChanged: "Room changed on {doc}",
  meetAssignedTitleNew: "Room assigned to {doc}",
  meetAssignedBodyChanged: "Your meeting was moved to {room}{location}.",
  meetAssignedBodyNew: "{room}{location} has been booked for your meeting.",
  meetRemovedTitle: "Room removed from {doc}",
  meetRemovedBody: "Administration removed the room assignment — the request is back in the queue for a new room.",
  meetTimeChangedTitle: "Request {doc} time changed by Administration",
  meetTimeChangedBody: "New schedule: {start} → {end}.{note}",
  meetCompletedTitle: "Meeting completed — {doc}",
  meetCompletedBody: "Your meeting \"{title}\" is marked as completed. Thank you.",
  meetUnassignedTitle: "{count} approved meeting(s) still waiting for a room",
  meetUnassignedBody: "Waiting more than 24h without a room assignment:\n{list}",
  meetUnassignedItem: "• {doc} — {title} ({when}, {pax} pax)",
  meetCancelledByAdminTitle: "Request {doc} cancelled by Administration",
  meetCancelledByAdminBody: "Your meeting request was cancelled by the Administration Department.",
  meetCancelledToAdminTitle: "Meeting cancelled — {doc}",
  meetCancelledToAdminBody: "The meeting request was cancelled by the Administration Department.",
  meetItTitle: "🖥 IT assist needed — {doc}",
  meetItBody: "\"{title}\" on {when} ({pax} pax) needs IT presentation support. Administration is arranging the room — please stand by to assist.",
  meetApprovedTitle: "Meeting approved — {doc}",
  meetApprovedBody: "\"{title}\" on {when} has been approved. Administration is arranging the room.",
  meetInviteTitle: "Meeting invitation — {doc}",
  meetInviteBody: "You are invited to \"{title}\" on {when} ({pax} pax).",
  meetRsvpSummaryTitle: "Participant RSVP summary — {doc}",
  meetRsvpSummaryBody: "📝 {title}\n✅ Join: {join} · ❌ Busy: {busy} · ⏳ Pending: {pending}",
  carAdminEditedTitle: "Request {p1} updated by Administration",
  carAssignedRequesterTitle: "Vehicle assigned to {p1}",
  carAssignedRequesterBody: "{p1} ({p2}) has been assigned for your trip{p3}.{p4}",
  carSharedLiveRequesterTitle: "Trip shared — {p1}",
  carSharedLiveRequesterBody: "Your trip {p1} is now shared with {p2} ({p3} · {p4}). One car and driver serve both requests.",
  carAssignmentChangedTitle: "Assignment changed for {p1}",
  carAssignedDriverTitle: "You are the driver for {p1}",
  carAssignedDriverBody: "{p1} ({p2}) · {p3} → {p4} · pickup {p5} → {p6}.{p7}",
  carTimeChangedTitle: "Request {p1} time changed by Administration",
  carTimeChangedBody: "New schedule: {p1} → {p2}.{p3}",
  carTripCompletedTitle: "Trip completed for {p1}",
  carTripCompletedBody: "Distance: {p1} km",
  carManualCloseRequesterTitle: "Trip completed for {p1}",
  carManualCloseRequesterBody: "Closed by Administration after the return window. Return reading: {p1}{p2}.",
  tripStartingSoonTitle: "{p1}'s trip — {p2}",
  tripStartingSoonBody: "Vehicle {p1} ({p2}){p3} is arranged for your trip starting {p4}.",
  tripOdometerNotCapturedTitle: "Odometer not captured — {p1}",
  tripOdometerNotCapturedBody: "{p1} tapped Ready {p2} min ago but the dashboard photo + number never arrived, so the trip is not started. {p3} is treated as out on the road and stays reserved. Get the reading, or close the trip manually from the request page.",
  tripAutoClosedAdminTitle: "🤖 Auto-closed — {p1}",
  tripAutoClosedAdminBody: "{p1} never tapped \"🏁 Back at Office\" and the window ended, so the ride was closed and {p2} returned to the pool automatically.",
  tripWindowEndedAdminTitle: "Window ended — {p1}",
  tripWindowEndedAdminBody: "{p1} / {p2} were assigned, but nobody confirmed the trip, so the booking was released and the car returned to the pool. Assign again if the ride still has to happen.",
  tripStartPassedTitle: "⏳ Start time passed — {p1}",
  tripNoVehicleAssignedTitle: "🚗 No vehicle assigned — {p1}",
  tripNoVehicleAssignedBody: "Approved, but {p1} passed without a car being assigned. Assign a vehicle or cancel it so the requester is not left waiting.",
  tripClosedUnservedTitle: "Closed unserved — {p1}",
  tripOdometerMissingTitle: "Odometer missing — {p1}",
  tripOdometerMissingBody: "{p1}{p2} has no {p3}. Open the car panel, enter the kilo and attach the dashboard photo so the monthly usage stays correct.",
  tripServiceDueTitle: "🛠 {p1} is due for service",
  tripServiceDueBody: "{p1} km since the last service (every {p2} km) — book it before the next trip.",
  tripOverdueTitle: "🏁 Trip overdue — {p1}",
  tripOverdueBody: "{p1} has not tapped \"Back at Office\" {p2} min after the window ended ({p3}). Vehicle {p4} is still reserved{p5}. Use the request page to complete the trip or release the assignment.",
  tripReturnOverdueTitle: "🏁 Return overdue — {p1} ({p2}h {p3}m)",
  tripReturnOverdueBody: "{p1} has not tapped \"Back at Office\". {p2} is still held and cannot be assigned. Close the trip manually with the return km from the request page (Cars → request → Odometer / Close trip).",
  announcementNotifyTitle: "{p1} — {p2}",
  announcementPriorityRaisedTitle: "🔺 Priority raised to {p1} — {p2}",
  supplyApprovedTitle: "Supplies approved — {p1}",
  supplyApprovedBody: "Administration is preparing your items. You will be told when they are ready to collect.",
  supplyBuyingTitle: "Buying your supplies — {p1}",
  supplyBuyingBody: "Administration is buying the items. Expected ready to collect: {p1}.",
  supplyReadyToCollectTitle: "Ready to collect — {p1}",
  supplyReadyToCollectBody: "Your items are ready. Please collect them from the {p1}.",
  supplyOutOfStockTitle: "Request {p1} — some items are out of stock",
  supplyOutOfStockBody: "Short items: {p1}. Administration will restock and fulfill later.",
  supplyHandedOverTitle: "Supplies handed over — {p1}",
  supplyHandedOverBody: "The items were handed over and the stock ledger has been updated. Please confirm you received them.",
  supplyPartlyIssuedTitle: "Some items issued — {p1}",
  supplyPartlyIssuedBody: "The items we had in stock were handed over. The rest is being bought and we will tell you when it is ready.",
  supplyCollectionConfirmedTitle: "Collection confirmed — {p1}",
  supplyCollectionConfirmedBody: "{p1} confirmed receiving the items.",
  supplyCancelledTitle: "Request {p1} cancelled by Administration",
  supplyNotFulfilledTitle: "Supply request {p1} not fulfilled",
  lowStockAlertTitle: "Low stock — {p1}",
  lowStockAlertBody: "{p1} has {p2} {p3} free{p4} (threshold {p5}). Suggested restock: {p6} {p7}.",
  supplyStillWaitingTitle: "Still waiting — {p1}",
  supplyStillWaitingBody: "Your items have been ready for {p1} day{p2}. Please collect them from the {p3}.",
  supplyNotCollectedTitle: "Not collected — {p1}",
  supplyNotCollectedBody: "{p1} has not collected the items for {p2} days; they are still on the shelf.",
  workflowApprovalFallbackTitle: "Approval fallback — {p1}",
  workflowApprovalFallbackBody: "{p1}: {p2}.",
  workflowApprovedIntermediateTitle: "Request {p1} approved at level {p2}",
  workflowApprovedIntermediateBody: "Approved so far — {p1} now waits at approval level {p2}.",
  workflowApprovedAutoAdminTitle: "Request {p1} approved",
  workflowApprovedAutoAdminBody: "Approved — Administration department requests need no separate Administration sign-off.",
  workflowApprovedFinalTitle: "Request {p1} approved",
  workflowApprovedFinalBody: "Your request has been fully approved.",
  workflowRejectedTitle: "Request {p1} rejected",
  workflowReturnedTitle: "Request {p1} returned",
  workflowWithdrawnTitle: "Request {p1} withdrawn by requester",
  workflowWithdrawnBody: "{p1} was cancelled while awaiting approval. Reason: {p2}",
  workflowCancelledByAdminTitle: "Request {p1} cancelled by Administration",
  workflowCancelledByAdminBody: "{p1} was cancelled. Reason: {p2}",
  workflowEscalatedRequesterTitle: "Request {p1} escalated",
  workflowEscalatedRequesterBody: "Your request is taking longer than usual and has been escalated.",
  workflowUrgentSlaRequesterTitle: "Urgent request {p1} is past its SLA",
  workflowUrgentSlaRequesterBody: "Your urgent request has waited more than {p1}h at level {p2}. {p3}",
  workflowHeadStepPassedTitle: "Request {p1} needs approval",
  workflowHeadStepPassedBody: "{p1}h with no decision at the head step — it passed to you as the next head",
  procurementPricingNeededBody: "{p1}: {p2}. Set the estimates so the approval chain can be chosen.",
  procurementPricedTitle: "Priced — {p1}",
  procurementPricedBody: "Administration set the estimates ({p1} Ks) and sent the request into approval.",
  procurementCategoryCorrectedTitle: "Category corrected — {p1}",
  procurementCategoryCorrectedBody: "Administration corrected the category: {p1}. Reason: {p2}",
  poGoodsReceivedTitle: "Goods received — {p1}",
  poItemsArrivedTitle: "Your items arrived — {p1}",
  poItemsArrivedBody: "The items you requested have arrived — {p1} (PO {p2}) delivered them. Administration will hand them over next.",
  poRequestCompleteTitle: "Your request is complete — {p1}",
  fleetAbsenceTitle: "🗓 Driver absence — {p1}",
  fleetAbsenceBody: "{p1} is on leave {p2} on {p3}{p4}.{p5}",
  delegationReceivedTitle: "Approval delegation received",
  delegationReceivedBody: "{p1} delegated approvals to you from {p2} to {p3}",
  digDayTitle: "📋 <b>Day-end — trips without \"Back at Office\"</b>",
  digDayHeld: "<b>🏁 Overdue returns — close with the return km:</b>",
  digDayNoBack: "<b>🤖 Auto-closed (window ended, driver never tapped):</b>",
  digDayMileage: "<b>🧮 Mileage open (trip STARTED — complete the trip form):</b>",
  digDayFooter: "<i>Ask drivers to tap 🏁 Back at Office right when they return and send the return odometer photo + km — the trip closes and the car frees once both are in.</i>",
  digShiftTitle: "🔄 <b>Shift handover — {time}</b>",
  digShiftOnRoad: "<b>🚗 On the road ({n}):</b>",
  digShiftDelayed: "<b>⏰ Delayed ({n}) — driver reported a later return:</b>",
  digShiftToday: "<b>📅 Still to come today ({n}):</b>",
  digShiftBlocked: "<b>🛠 Blocked vehicles ({n}):</b>",
  digShiftDistance: "<b>🛣️ Today's distance ({km} km):</b>",
  digWeeklyTitle: "🗓️ <b>Weekly fleet usage — {from} → {to}</b>",
  digWeeklyPerVehicle: "<b>Per vehicle:</b>",
  digWeeklyFlagged: "<i>⚠️ = more than 30% above the fleet average per km — check the fuel receipts or the odometer entry.</i>",
  digFerryTitle: "🚐 <b>Ferry digest — {date}</b>",
  digFerryStarted: "<b>🚀 Started ({n})</b>",
  digFerryReturned: "<b>🏁 Returned ({n})</b>",
  digFerryOpen: "<b>⏳ Still open ({n})</b>",
  digFerryCorrected: "<b>✏️ Corrected ({n})</b>",
  digFerryCancelled: "<b>✖️ Cancelled ({n})</b>",
  digFerrySummary: "<b>📊 {count} {tripWord} today · {km} km{top}</b>",
  digDayHeldItem: "• {doc} — {driver} · {vehicle} · ended {ended}{late}",
  digDayNoBackItem: "• {doc} — {driver} · {vehicle} · ended {ended}",
  digDayMileageItem: "• {doc} — {driver} · {vehicle}",
  digDayLate: " · {days} d late",
  digShiftOnRoadItem: "• {doc} — {vehicle} · {driver} · planned end {planned}{eta}",
  digShiftDelayedItem: "• {doc} — ETA {eta} (planned {planned})",
  digShiftTodayItem: "• {time} — {doc} · {vehicle}{driver}",
  digShiftBlockedItem: "• {vehicle} — {reason} · until {until}",
  digShiftDistanceItem: "• {plate} — {km} km",
  digWeeklyItem: "• {plate} — {parts}{flag}",
  digMore: "• …and {count} more",
  digFerryStartedItem: "• {at} — {vehicle} · {driver} · {km} km{outFor}",
  digFerryReturnedItem: "• {at} — {vehicle} · {endKm} km · {tripKm} km · {took}",
  digFerryOpenItem: "• {vehicle} — {driver} · {state}{late}",
  digFerryCorrectedItem: "• {vehicle} · {km} — {note}",
  digFerryCancelledItem: "• {vehicle} · {driver} · {at}{auto}",
  digFerryOpenStatePhoto: "photo sent {at}, kilo missing",
  digFerryOpenStateMissing: "no kilo/photo since {at}",
  digFerryOpenStateOut: "out since {at} ({span})",
  digFerryLate: " · {days} d late",
  digFerryAuto: " · auto: start never completed",
  digFerryCorrectedNoReadings: "readings changed",
  digFerryCorrectedNoNote: "no note",
  carsReadyAssignTitle: "🚗 Ready to assign — {doc}",
  carsReadyAssignBody: "{route} · {when} · {pax}{type} · Approved — pick a vehicle and driver.",
  carsEtaTitleClash: "Delay + driver clash — {doc}",
  carsEtaTitle: "Delay reported — {doc}",
  carsEtaBodyLate: "{reporter} reports the car ({vehicle}) will be back around {when} — past the planned {planned}. The car stays blocked until then (or Back at Office).{clash}",
  carsEtaBodyOnTime: "{reporter} reports the car ({vehicle}) will be back around {when} (planned: {planned}).{clash}",
  carsUpdatedItem: "{field}: {from} → {to}",
  carsAssignChangedVehicle: "Vehicle: {prev} → {vehicle} ({brand})",
  carsAssignChangedDriver: "Driver: {driver}.",
  carsAssignChangedDriverGeneric: "Driver has been updated.",
  carsAssignChangedSchedule: "Schedule: {start} → {end} (unchanged unless you were told otherwise).",
  carsCancelTitleRequester: "Request {doc} cancelled",
  carsCancelTitleAdmin: "Request {doc} cancelled by Administration",
  carsCancelBodyRequester: "You cancelled this car request.",
  carsCancelBodyAdmin: "Your car request was cancelled by the Administration Department.",
  carsAdminCloseTitle: "🏁 Trip closed manually — {doc}",
  carsAdminCloseBody: "Administration closed this trip after the return window and recorded {km}{est}.",
  tripAutoCompletedBody: "The trip window ended, so the request was closed automatically.",
  tripEscalatedTitle: "Driver has not acknowledged — {doc}",
  tripEscalatedBody: "{driver} has not tapped ✓ Noted for the trip that started {when} (vehicle {vehicle}). {note}",
  tripEscalatedNoteReminded: "Driver was reminded on Telegram.",
  tripEscalatedNoteNoTelegram: "Driver has no Telegram link — reach them directly.",
  tripStartPassedBodyPending: "Your car request for {when} is still awaiting approval, so the trip could not start on time. Contact Administration — or submit a new request — if you still need the vehicle.",
  tripStartPassedBodyApproved: "Your car request for {when} was approved, but no vehicle was assigned before the start time passed. Contact Administration: the trip needs to be re-planned.",
  tripExpiredAdminBodyAssigned: "A car and driver were assigned but the driver never confirmed the trip, and the window has now passed — the request was closed.",
  tripExpiredAdminBodyNoCar: "The trip window ended with no vehicle assigned, so the request was closed unserved.",
  ferryStallTitle: "⏳ Ferry start not finished — {vehicle}",
  ferryStallBody: "{driver} picked the car at {at} and it is still open ({what}).",
  ferryStallPhotoMissing: "photo received at {at}, kilo missing",
  ferryStallNoPhoto: "no kilo/photo yet",
  announcementFallbackTitle: "📢 {title}",
  procPricingTitle: "Pricing needed — {doc}",
  procItApprovedTitle: "IT review approved — {doc}",
  procItReturnedTitle: "IT review returned — {doc}",
  procItApprovedBody: "IT review passed: {note}. You can submit the purchase request for approval now.",
  procCategoryCorrectedItem: "{description}: {old} → {new}",
  poCreatedTitle: "Purchase order raised — {po}",
  poApprovedTitle: "Purchase order approved — {po}",
  poCreatedBody: "A purchase order ({po}) was raised for your approved {doc}.",
  poApprovedBody: "Purchase order {po} for your {doc} was approved and sent to the vendor.",
  poGoodsBodyCollect: "Your order has arrived: {grn} accepted {count} item(s) from {po}. Collect them from the {store}.",
  poGoodsBodyService: "Your order has arrived: {grn} recorded the service bought on {po}. Nothing needs collecting — the Administration office will confirm it with you.",
  poRequestCompleteBody: "Everything on {doc} has arrived: {accepted} accepted unit(s) across {receiptCount} receipt(s) ({grns}) from {poCount} purchase order(s) ({pos}).{assets} Open the request to see every line.",
  invCancelDefaultBody: "Your supply request was cancelled by the Administration Department.",
  invNotFulfilledDefaultBody: "The Administration Department could not fulfill this request.",
  invReorderTitle: "Reorder — {count} {word}",
  invReorderBody: "{count} {word} below reorder level:\n{lines}\nOpen Inventory to act.",
  invReorderItem: "{code} {name}: {available} {unit} free{reserved} (reorder level {reorder}); suggested order {qty} {unit}{cost}.",
  wfRejectedInternalBody: "Your request was rejected. Please contact Administration for details.",
  wfReturnedDefaultBody: "Please review and resubmit.",
  wfApproverSubmittedTitle: "New request {doc}",
  wfApproverSubmittedBody: "{title} awaits approval",
  wfApproverNextTitle: "Request {doc} needs approval (L{level})",
  wfApproverNextBody: "{title}",
  wfApproverEscalatedTitle: "Escalated: {doc}",
  wfApproverEscalatedBody: "Pending > {hours}h at level 1",
  wfApproverUrgentTitle: "Urgent request {doc} is past its SLA",
  wfApproverUrgentBody: "{title}: more than {hours}h at level {level} ({role}) — needs a decision",
  fleetExpiryDriverTitle: "🪪 Driver license expiring — {label}",
  fleetExpiryDocTitle: "📄 {docLabel} expiring — {label}",
  fleetExpiryBody: "{docLabel} for {label} {when} — {date}. Start the renewal and update the record.",
  fleetExpiryWhenExpired: "has EXPIRED",
  fleetExpiryWhenToday: "expires TODAY",
  fleetExpiryWhenInDays: "expires in {days} day(s)",
  licenseExpiredTitle: "🔴 Import/Export license — {name} expired {days} day{daysWord} ago",
  licenseExpiringTitle: "🛂 Import/Export license — {name} expires in {days} day{daysWord}",
  licenseExpiredBody: "Registration No. {reg} · due {due} — the license has LAPSED. Renew it and upload the new certificate.",
  licenseExpiringBody: "Registration No. {reg} · due {due} ({threshold}-day reminder). Start the renewal and upload the new certificate.",
  clamavStaleTitle: "ClamAV definitions are stale ({age})",
  clamavStaleBody: "{parts}Definitions are older than 48 hours. Run freshclam or check the ClamAV container. Uploads are still scanned with these old definitions.",
  clamavStaleAgeMore: "more than 48 hours old",
  clamavStaleAgeHours: "{hours} hours old",
  clamavUnavailableTitle: "ClamAV scanner is unavailable",
  clamavUnavailableBody: "{message}. File uploads are refused while the scanner is down. Check the ClamAV container and the System Health card in Settings.",
  clamavUnreachable: "Virus scanner is not reachable",
  tgMirrorAlertTitle: "⚠️ Telegram mirror failures: {count} in the last hour",
  tgMirrorAlertBody: "{count} notification mirrors did not reach Telegram in the last hour ({rejected} rejected by Telegram, {network} network errors). Check Settings → Telegram (bot token / enabled) and the backend log ('telegram mirror skipped ... reason=rejected|network-error').",

  // --- conditional / variable notification fragments & digest details ---
  carAssignedDriverNote: " — Driver {name}",
  carAssignedSharedNote: " Note: this is a SHARED trip — you ride the same car as another request in this window.",
  carAssignedLiveShareNote: " Note: your trip shares a car that is already on the way (live shared ride) with {p1} → {p2} — one car and driver serve both requests.",
  carAssignedSpecialNote: " ⭐ Special: {note}",
  carTimeChangeNote: " Note: {note}",
  carsReadyPickupNote: " (pickup {pickup})",
  carsReadyWhen: "{start} → {end}",
  carsReadyPax: "{count} pax",
  carsReadyTypeNote: " · {type}",
  carsEtaReporterUser: "AMS user {username}",
  carsEtaReporterDriver: "Driver {name}",
  carsEtaVehicle: "{brand} · {vehicle}",
  carsEtaClashNote: " ⚠️ Driver clash: they are also booked on {doc} from {start} — one driver cannot take both, reassign or shift that trip.",
  carsUpdatedFieldDestination: "Destination",
  carsUpdatedFieldPurpose: "Purpose",
  carsUpdatedFieldPassengers: "Passengers",
  carsUpdatedFieldDriver: "Driver needed",
  carsUpdatedFieldInstructions: "Trip instructions",
  carsUpdatedYes: "Yes",
  carsUpdatedNoSelfDrive: "No (self-drive)",
  carManualCloseEstimated: " (estimated)",
  carsCloseKm: "{km} km",
  carsCloseDistance: " · {km} km",
  tripStartingSoonToday: "Today",
  tripStartingSoonTomorrow: "Tomorrow",
  tripStartingSoonDriverNote: " with driver {driver}",
  tripOverdueNoteNudged: " — driver was nudged on Telegram",
  tripOverdueNoteStopped: " — nudges stopped after 24 h, call the driver",
  tripOverdueNoteNoTelegram: " — driver has no Telegram, call them",
  tripOdometerMissingDriverNote: " ({driver})",
  tripOdometerMissingJoin: " and ",
  tripOdometerMissingReady: "departure kilometre (Ready)",
  tripOdometerMissingBack: "return kilometre (Back at office)",
  announcementDefaultLabel: "Announcement",
  announcementCodePart: " ({code})",
  announcementUnackedSeparator: ", ",
  announcementUnackedMore: " …",
  invShortageItem: "{code} (need {requested}, have {available})",
  invLowStockReservedNote: " ({balance} on shelf, {reserved} reserved for approved requests)",
  invReorderReservedNote: " ({balance} on shelf, {reserved} reserved)",
  invReorderFallbackLevel: "≈3× threshold {threshold}",
  invReorderCostNote: " (≈ {cost})",
  invReorderItemWordOne: "item",
  invReorderItemWordMany: "items",
  supplyDayPlural: "s",
  wfUrgentNextNotified: "The next approvers have been told.",
  wfUrgentLastApprover: "It is with the last approver.",
  wfApproverRoleFallback: "approval",
  procPricingItem: "{description} ×{quantity}",
  procPricingListSeparator: ", ",
  poRequestCompleteAssets: " Asset tag(s): {tags}.",
  poListNone: "none",
  poDocFallback: "request",
  fleetAbsenceFullDay: "a full day",
  fleetAbsenceHalfDay: "the {part} half",
  fleetAbsenceMorning: "morning",
  fleetAbsenceEvening: "evening",
  fleetAbsenceReasonNote: " ({reason})",
  fleetAbsenceClashNote: " ⚠️ {count} assigned trip(s) fall inside this window ({docs}) — re-assign them.",
  licenseDayPlural: "s",
  clamavMetaVersion: "ClamAV {version}",
  clamavMetaDefinitions: "definitions #{version}",
  clamavMetaDate: "dated {date}",
  clamavMetaSeparator: " · ",
  clamavStalePartsSuffix: ". ",
  meetRoomLocationNote: " ({location})",
  meetRoomCardLocation: " · {location}",
  meetTimeChangeNote: " Note: {note}",
  meetDriverPhoneNote: " ({phone})",
  tgJoinWhoSeparator: " · ",
  tgJoinUsername: " (@{username})",
  fallbackDriver: "The driver",
  fallbackVehicle: "The vehicle",
  fallbackDriverLower: "the driver",
  fallbackVehicleLower: "the vehicle",
  fallbackRequester: "The requester",
  fallbackCar: "The car",
  fallbackNoDriver: "no driver",
  fallbackVehicleWord: "vehicle",
  fallbackUnknown: "Unknown",
  fallbackDash: "—",
  digWeeklySummary: "🛣️ <b>{km} km</b> · ⛽ {fuel} MMK{perKm}",
  digWeeklyPerKm: " · {perKm} MMK/km",
  digWeeklyLitres: "⛽ {litres} L · {price} MMK/L",
  digWeeklyPartKm: "{km} km",
  digWeeklyPartFuel: "{fuel} MMK",
  digWeeklyPartLitres: "{litres} L",
  digWeeklyPartPerKm: "{perKm} MMK/km",
  digWeeklyFlag: " ⚠️ high",
  digShiftEtaSuffix: " · ⏰ ETA {eta}",
  digShiftDriverSuffix: " · {driver}",
  digShiftReasonFallback: "Unavailable",
  digFerryOutFor: " · out {span}",
  digFerryCorrectedReadings: "{start} → {end} km",
  digFerryTripOne: "trip",
  digFerryTripMany: "trips",
  digFerryTop: " · {vehicle} ({count})",
};

/** One optional template field: only a non-empty string overrides the current text. */
function cleanTpl(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.trim() !== '' ? v : fallback;
}

/** Old auto-generated keys kept as read aliases so saved overrides survive the rename. */
const LEGACY_DRIVER_TEMPLATE_ALIASES: Record<string, keyof DriverTemplates> = {
  carsNtf01T: 'carAdminEditedTitle',
  carsNtf02T: 'carAssignedRequesterTitle',
  carsNtf03B: 'carAssignedRequesterBody',
  carsNtf04T: 'carAssignmentChangedTitle',
  carsNtf05T: 'carAssignedDriverTitle',
  carsNtf06B: 'carAssignedDriverBody',
  carsNtf07T: 'carTimeChangedTitle',
  carsNtf08B: 'carTimeChangedBody',
  carsNtf09T: 'carTripCompletedTitle',
  carsNtf10B: 'carTripCompletedBody',
  carsNtf11T: 'carManualCloseRequesterTitle',
  carsNtf12B: 'carManualCloseRequesterBody',
  tripRemNtf01T: 'tripStartingSoonTitle',
  tripRemNtf02B: 'tripStartingSoonBody',
  tripRemNtf03T: 'tripOdometerNotCapturedTitle',
  tripRemNtf04B: 'tripOdometerNotCapturedBody',
  tripRemNtf05T: 'tripAutoClosedAdminTitle',
  tripRemNtf06B: 'tripAutoClosedAdminBody',
  tripRemNtf07T: 'tripWindowEndedAdminTitle',
  tripRemNtf08B: 'tripWindowEndedAdminBody',
  tripRemNtf09T: 'tripStartPassedTitle',
  tripRemNtf10T: 'tripNoVehicleAssignedTitle',
  tripRemNtf11B: 'tripNoVehicleAssignedBody',
  tripRemNtf12T: 'tripClosedUnservedTitle',
  tripRemNtf13T: 'tripOdometerMissingTitle',
  tripRemNtf14B: 'tripOdometerMissingBody',
  tripRemNtf15T: 'tripServiceDueTitle',
  tripRemNtf16B: 'tripServiceDueBody',
  tripRemNtf17T: 'tripOverdueTitle',
  tripRemNtf18B: 'tripOverdueBody',
  tripRemNtf19T: 'tripReturnOverdueTitle',
  tripRemNtf20B: 'tripReturnOverdueBody',
  annNtf01T: 'announcementNotifyTitle',
  annNtf02T: 'announcementPriorityRaisedTitle',
  invNtf01T: 'supplyApprovedTitle',
  invNtf02B: 'supplyApprovedBody',
  invNtf03T: 'supplyBuyingTitle',
  invNtf04B: 'supplyBuyingBody',
  invNtf05T: 'supplyReadyToCollectTitle',
  invNtf06B: 'supplyReadyToCollectBody',
  invNtf07T: 'supplyOutOfStockTitle',
  invNtf08B: 'supplyOutOfStockBody',
  invNtf09T: 'supplyHandedOverTitle',
  invNtf10B: 'supplyHandedOverBody',
  invNtf11T: 'supplyPartlyIssuedTitle',
  invNtf12B: 'supplyPartlyIssuedBody',
  invNtf13T: 'supplyCollectionConfirmedTitle',
  invNtf14B: 'supplyCollectionConfirmedBody',
  invNtf15T: 'supplyCancelledTitle',
  invNtf16T: 'supplyNotFulfilledTitle',
  invNtf17T: 'lowStockAlertTitle',
  invNtf18B: 'lowStockAlertBody',
  invNtf19T: 'supplyStillWaitingTitle',
  invNtf20B: 'supplyStillWaitingBody',
  invNtf21T: 'supplyNotCollectedTitle',
  invNtf22B: 'supplyNotCollectedBody',
  wfNtf01T: 'workflowApprovalFallbackTitle',
  wfNtf02B: 'workflowApprovalFallbackBody',
  wfNtf03T: 'workflowApprovedIntermediateTitle',
  wfNtf04B: 'workflowApprovedIntermediateBody',
  wfNtf05T: 'workflowApprovedAutoAdminTitle',
  wfNtf06B: 'workflowApprovedAutoAdminBody',
  wfNtf07T: 'workflowApprovedFinalTitle',
  wfNtf08B: 'workflowApprovedFinalBody',
  wfNtf09T: 'workflowRejectedTitle',
  wfNtf10T: 'workflowReturnedTitle',
  wfNtf11T: 'workflowWithdrawnTitle',
  wfNtf12B: 'workflowWithdrawnBody',
  wfNtf13T: 'workflowCancelledByAdminTitle',
  wfNtf14B: 'workflowCancelledByAdminBody',
  wfNtf15T: 'workflowEscalatedRequesterTitle',
  wfNtf16B: 'workflowEscalatedRequesterBody',
  wfNtf17T: 'workflowUrgentSlaRequesterTitle',
  wfNtf18B: 'workflowUrgentSlaRequesterBody',
  wfNtf19T: 'workflowHeadStepPassedTitle',
  wfNtf20B: 'workflowHeadStepPassedBody',
  procNtf01B: 'procurementPricingNeededBody',
  procNtf02T: 'procurementPricedTitle',
  procNtf03B: 'procurementPricedBody',
  procNtf04T: 'procurementCategoryCorrectedTitle',
  procNtf05B: 'procurementCategoryCorrectedBody',
  poNtf01T: 'poGoodsReceivedTitle',
  poNtf02T: 'poItemsArrivedTitle',
  poNtf03B: 'poItemsArrivedBody',
  poNtf04T: 'poRequestCompleteTitle',
  fleetNtf01T: 'fleetAbsenceTitle',
  fleetNtf02B: 'fleetAbsenceBody',
  delegNtf01T: 'delegationReceivedTitle',
  delegNtf02B: 'delegationReceivedBody',
};
function legacyAliasFor(key: keyof DriverTemplates): string | null {
  for (const [oldKey, newKey] of Object.entries(LEGACY_DRIVER_TEMPLATE_ALIASES)) {
    if (newKey === key) return oldKey;
  }
  return null;
}

/** Merge a saved/stored template set over the defaults (missing/blank -> default). */
/** Fold the old refusal wording under the driver wording, field by field.
 * The old row was edited in Settings -> Telegram before the move. A field set
 * in the current row wins. A blank or missing field falls through to the old
 * words, then to the built-in words. Settings and the bot both use this. */
/**
 * Upgrade pre-P4 / pre-Myanmar saved refusal copies without writing the DB.
 * Older saved rows copied the old built-in wording, which still told the driver
 * to retype a number without a new photo (contradicting the P4 pending-clear
 * rule) or contained English sentences. Only the known legacy built-in shapes
 * are upgraded; a real custom sysadmin wording is preserved.
 */
function upgradeLegacyDriverTemplate(key: keyof DriverTemplates, value: string): string {
  const v = value.trim();
  if (key === 'rejectBelowDeparture') {
    if (/Start Kilo|END Kilo/.test(v) || (/ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ/.test(v) && !/ဓာတ်ပုံအသစ်/.test(v))) {
      return DEFAULT_DRIVER_TEMPLATES.rejectBelowDeparture;
    }
  }
  if (key === 'rejectBelowLastReturn') {
    if (
      /Start Kilo/.test(v) ||
      (/ဂဏန်းကို စစ်ပြီး ပြန်ရိုက်ထည့်ပါ|ဂဏန်းသာ/.test(v) && !/ဓာတ်ပုံအသစ်/.test(v)) ||
      (v.startsWith('⚠️ စထွက်ချိန် odometer ဂဏန်း') && v.includes('ကားရဲ့ နောက်ဆုံး'))
    ) {
      return DEFAULT_DRIVER_TEMPLATES.rejectBelowLastReturn;
    }
  }
  if (key === 'rejectGeneric') {
    if (/ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ|ဂဏန်းကို စစ်ပြီး ပြန်ရိုက်ထည့်ပါ/.test(v) && !/ဓာတ်ပုံအသစ်/.test(v)) {
      return DEFAULT_DRIVER_TEMPLATES.rejectGeneric;
    }
  }
  if (key === 'rejectRetryPrompt') {
    if (/ဂဏန်း ပြန်ရိုက်ပါ/.test(v) && !/ဓာတ်ပုံအသစ်/.test(v)) {
      return DEFAULT_DRIVER_TEMPLATES.rejectRetryPrompt;
    }
  }
  if (key === 'rejectSamePhotoCar') {
    if (/Kilo/.test(v) && !/ဓာတ်ပုံအသစ်/.test(v)) return DEFAULT_DRIVER_TEMPLATES.rejectSamePhotoCar;
  }
  if (key === 'rejectSamePhotoFerry') {
    if (
      /Kilo|\{stage\} Kilo/.test(v) ||
      /ဂဏန်းဖြင့် ခရီးစဉ်ကို ပိတ်နိုင်ပြီး/.test(v) ||
      /စထွက်ချိန် \(Start\)[\s\S]*ဂဏန်းနဲ့တင် ပိတ်လိုက်ပါမယ်/.test(v)
    ) {
      return DEFAULT_DRIVER_TEMPLATES.rejectSamePhotoFerry;
    }
  }
  if (key === 'odoStageStart' && v === 'Start (ထွက်ခွာ)') return DEFAULT_DRIVER_TEMPLATES.odoStageStart;
  if (key === 'odoStageEnd' && v === 'End (ရုံးပြန်ရောက်)') return DEFAULT_DRIVER_TEMPLATES.odoStageEnd;
  if (
    key === 'ferryReturnPhotoMissing' &&
    (v.startsWith('(return photo not on file') ||
      v === '(ပြန်ရောက် odometer ဓာတ်ပုံ မရှိပါ — Administration က နောက်မှ တောင်းနိုင်ပါသည်)')
  ) {
    return DEFAULT_DRIVER_TEMPLATES.ferryReturnPhotoMissing;
  }
  if (
    key === 'ferryReturnDone' &&
    (v === '✅ ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} {from} → {to} km{kmPart}{timePart}' ||
      v === '✅ Vehicle {vehicleNo} Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} {from} → {to} km{kmPart}{timePart}')
  ) {
    return DEFAULT_DRIVER_TEMPLATES.ferryReturnDone;
  }
  if (key === 'ferryAskReturnPhoto' && v === '🏁 ရုံးပြန်ရောက် — odometer ဓာတ်ပုံကို ပို့ပါ') {
    return DEFAULT_DRIVER_TEMPLATES.ferryAskReturnPhoto;
  }
  if (
    key === 'ferryAskPhoto' &&
    (v === '📷 မထွက်ခွာမီ odometer ဓာတ်ပုံကို ပို့ပါ' ||
      v === 'Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ')
  ) {
    return DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto;
  }
  if (key === 'nextTripBlockedToast' && /Back at Office အရင်လုပ်ပါ/.test(v) && !/အခြားခရီးစဉ်/.test(v)) {
    return DEFAULT_DRIVER_TEMPLATES.nextTripBlockedToast;
  }
  if (key === 'odoOtherTripActive' && /Live trip/.test(v)) return DEFAULT_DRIVER_TEMPLATES.odoOtherTripActive;
  return value;
}

export function mergeLegacyRefusal(current: Partial<DriverTemplates> | null | undefined, legacy: Partial<DriverTemplates> | null | undefined): DriverTemplates {
  const out = { ...DEFAULT_DRIVER_TEMPLATES };
  const pick = (key: keyof DriverTemplates): string => {
    const cur = current?.[key];
    if (typeof cur === 'string' && cur.trim() !== '') return cur;
    const alias = legacyAliasFor(key);
    const savedOld = alias ? (current as Record<string, unknown> | null | undefined)?.[alias] : undefined;
    if (typeof savedOld === 'string' && savedOld.trim() !== '') return savedOld;
    const old = legacy?.[key];
    return typeof old === 'string' && old.trim() !== '' ? old : DEFAULT_DRIVER_TEMPLATES[key];
  };
  for (const key of Object.keys(DEFAULT_DRIVER_TEMPLATES) as Array<keyof DriverTemplates>) {
    out[key] = upgradeLegacyDriverTemplate(key, pick(key));
  }
  return out;
}

export function normalizeDriverTemplates(input: Partial<DriverTemplates> | null | undefined): DriverTemplates {
  const out = { ...DEFAULT_DRIVER_TEMPLATES };
  const raw = input as Record<string, unknown> | null | undefined;
  for (const key of Object.keys(DEFAULT_DRIVER_TEMPLATES) as Array<keyof DriverTemplates>) {
    let val = input?.[key];
    if (typeof val !== 'string' || val.trim() === '') {
      const alias = legacyAliasFor(key);
      const oldVal = alias ? raw?.[alias] : undefined;
      if (typeof oldVal === 'string' && oldVal.trim() !== '') val = oldVal as never;
    }
    out[key] = upgradeLegacyDriverTemplate(key, cleanTpl(val, DEFAULT_DRIVER_TEMPLATES[key]));
  }
  return out;
}

/** Saved overrides only: drop keys whose text equals the built-in default, so a
 *  reset or a default-valued save pins nothing and later built-in changes flow. */
export function stripDefaultDriverTemplates(input: Partial<DriverTemplates> | null | undefined): Partial<DriverTemplates> {
  const out: Partial<DriverTemplates> = {};
  const raw = input as Record<string, unknown> | null | undefined;
  for (const key of Object.keys(DEFAULT_DRIVER_TEMPLATES) as Array<keyof DriverTemplates>) {
    let v = input?.[key];
    if (typeof v !== 'string' || v.trim() === '') {
      const alias = legacyAliasFor(key);
      const oldVal = alias ? raw?.[alias] : undefined;
      if (typeof oldVal === 'string') v = oldVal as never;
    }
    if (typeof v === 'string' && v !== DEFAULT_DRIVER_TEMPLATES[key]) out[key] = v;
  }
  return out;
}
