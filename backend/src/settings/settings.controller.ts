import { Body, Controller, ConflictException, Delete, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsInt, IsOptional, IsString, Matches, MaxLength, Max, Min, ValidateNested } from 'class-validator';
import { RoleName } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { Roles } from '../auth/roles.decorator';
import { PERMISSIONS } from '../auth/permissions';
import { ClamavHealthService } from './clamav-health.service';
import { LdapService, AdConfig } from './ldap.service';
import { HolidaysService, Holiday } from './holidays.service';
import { TimetableService, CompanyTimetable } from './timetable.service';
import { TelegramConfigService, TelegramConfig } from './telegram-config.service';
import { EmailConfigService, type EmailConfig } from '../notifications/email-config.service';
import { EmailTransportService } from '../notifications/email-transport';
import { NotificationDeliveriesService } from '../notifications/notification-deliveries.service';

class AdConfigDto {
  @IsOptional() @IsString() @MaxLength(255) url?: string;
  @IsOptional() @IsString() @MaxLength(255) baseDn?: string;
  @IsOptional() @IsString() @MaxLength(255) bindDn?: string;
  @IsOptional() @IsString() @MaxLength(255) bindPassword?: string;
  @IsOptional() @IsString() @MaxLength(64) defaultRole?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

class TestConnectionDto {
  @IsOptional() @IsString() url?: string;
  @IsOptional() @IsString() baseDn?: string;
  @IsOptional() @IsString() bindDn?: string;
  @IsOptional() @IsString() bindPassword?: string;
}

class HolidayListDto {
  @IsArray()
  @IsOptional()
  holidays?: Holiday[];
}

class OdoRejectDto {
  @IsOptional() @IsString() @MaxLength(2000) belowDeparture?: string;
  @IsOptional() @IsString() @MaxLength(2000) belowLastReturn?: string;
  @IsOptional() @IsString() @MaxLength(2000) samePhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) generic?: string;
}

class DriverTemplatesDto {
  @IsOptional() @IsString() @MaxLength(2000) askReadyHead?: string;
  @IsOptional() @IsString() @MaxLength(2000) askBackHead?: string;
  @IsOptional() @IsString() @MaxLength(2000) askConfirmPhotoNumber?: string;
  @IsOptional() @IsString() @MaxLength(2000) askConfirmButtonOk?: string;
  @IsOptional() @IsString() @MaxLength(2000) askConfirmButtonFix?: string;
  @IsOptional() @IsString() @MaxLength(2000) askNumberKnown?: string;
  @IsOptional() @IsString() @MaxLength(2000) askNumberFirst?: string;
  @IsOptional() @IsString() @MaxLength(2000) askNumberKept?: string;
  @IsOptional() @IsString() @MaxLength(2000) askSendNumberOnly?: string;
  @IsOptional() @IsString() @MaxLength(2000) askNumberOnlyWithPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) bareNumberKept?: string;
  @IsOptional() @IsString() @MaxLength(2000) recordSuccessReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) recordSuccessBack?: string;
  @IsOptional() @IsString() @MaxLength(2000) legStartCaption?: string;
  @IsOptional() @IsString() @MaxLength(2000) legEndCaption?: string;
  @IsOptional() @IsString() @MaxLength(2000) confirmRecorded?: string;
  @IsOptional() @IsString() @MaxLength(2000) cancelDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) photoTooBig?: string;
  @IsOptional() @IsString() @MaxLength(2000) photoGetFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) odoDocumentAsPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) photoReceivedAskNumber?: string;
  @IsOptional() @IsString() @MaxLength(2000) photoConfirmText?: string;
  @IsOptional() @IsString() @MaxLength(2000) fixNumberPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) fixNumberToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) confirmExpiredToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) confirmNoNumberToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) confirmDoneToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) confirmFailedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) rejectRetryPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) rejectBelowDeparture?: string;
  @IsOptional() @IsString() @MaxLength(2000) rejectBelowLastReturn?: string;
  @IsOptional() @IsString() @MaxLength(2000) rejectGeneric?: string;
  @IsOptional() @IsString() @MaxLength(2000) rejectSamePhotoCar?: string;
  @IsOptional() @IsString() @MaxLength(2000) rejectSamePhotoFerry?: string;
  @IsOptional() @IsString() @MaxLength(2000) gateNotedFirstToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) gateReadyFirstToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) gateDepartFirstToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripChangeNotice?: string;
  @IsOptional() @IsString() @MaxLength(2000) liveShareNotice?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripChangeAckButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripChangeAckToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) departDoneToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) odoAutoReadyPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) odoAutoNoTrip?: string;
  @IsOptional() @IsString() @MaxLength(2000) odoDepartNext?: string;
  @IsOptional() @IsString() @MaxLength(2000) nextTripBlockedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) odoOtherTripActive?: string;
  @IsOptional() @IsString() @MaxLength(2000) gateReadyToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) gateBackToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) bothNeedOdoToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) bothDoneToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) bothConfirmToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackNoted?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackBack?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardGuide?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardNotedPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardPickupLabel?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardDestinationLabel?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnNoted?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnDepart?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnBackAtOffice?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnLate?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnRequesterArrived?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnRequesterArrivedDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnBothTrips?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnReportIssue?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaAskPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaMinutes30?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaMinutes60?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaMinutes180?: string;
  @IsOptional() @IsString() @MaxLength(2000) retaMinutes30?: string;
  @IsOptional() @IsString() @MaxLength(2000) retaMinutes60?: string;
  @IsOptional() @IsString() @MaxLength(2000) retaMinutes120?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaCustomButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaCustomPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaChooseToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaTypeTimeToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastAssignmentNotFound?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastNoPermission?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastInvalidRequest?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastTripFinished?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastDelayBadRequest?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastNotRequester?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastTripFinishedDelay?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastTripFinishedEta?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastNoDelayAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastEnterTime?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastEtaMovedDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastAlreadyRecorded?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastOdoReadyPartial?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastStaleMessage?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastEtaPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastEtaInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardCancelledBanner?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardCancelledBy?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardCancelledButtonsDead?: string;
  @IsOptional() @IsString() @MaxLength(2000) msgReceivedAck?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueAskLocation?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueAskPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueAskEndOdo?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueAskLocationFirst?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueAskEndOdoNumber?: string;
  @IsOptional() @IsString() @MaxLength(2000) issuePhotoTooBig?: string;
  @IsOptional() @IsString() @MaxLength(2000) issuePhotoGetFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueEndOdoNeedsPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueEndOdoInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueReported?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueReportFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueCancelled?: string;
  @IsOptional() @IsString() @MaxLength(2000) issueStartToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) carIssueRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carIssueRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carIssueAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carIssueAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carIssueLocationPart?: string;
  @IsOptional() @IsString() @MaxLength(2000) carIssueEndOdoPart?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReplacementAssignedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReplacementAssignedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReplacementDriverNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carRequestIncompleteTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carRequestIncompleteBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWaitingHandoverAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWaitingHandoverAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carOdoSupersededTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carOdoSupersededBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnTakeOver?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnHandOver?: string;
  @IsOptional() @IsString() @MaxLength(2000) handoverRequestText?: string;
  @IsOptional() @IsString() @MaxLength(2000) handoverCardWaiting?: string;
  @IsOptional() @IsString() @MaxLength(2000) handoverCardDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverAskPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverAskOdo?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverOdoNeedsPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverOdoInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverPhotoTooBig?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverPhotoGetFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverCancelled?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverWaitingHandover?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverStartToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverDoneToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) takeoverWaitingHandoverToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) handoverRecordedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) handoverDoneToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnLegReturn?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnAskPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnAskOdo?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnOdoNeedsPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnOdoInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnCancelled?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) legReturnStartToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryCancelButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryCommandWhileOdoPending?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryNotDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAskPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAskNumber?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryNumberSavedAskPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAskReturnPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAskReturnNumber?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryNoCars?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryCancelAfterStart?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryPickCar?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryDriverBlocked?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryStartNumberMissing?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryCancelled?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryReturnHead?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryLongOpen?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryReturnDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryReturnNewTrip?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryStartDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryError?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryLiveCarBlock?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryCarHeldBlock?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryOldLegBlock?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryOpenTripBlock?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryLatePhotoAttached?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryLatePhotoExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryLatePhotoAlready?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryLatePhotoSamePhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryLatePhotoNoMatch?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderStaleCarReturn?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryRejectedOdoNudge?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryNudgeOpen?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryNudgeReturn?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAutoReleasedDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAutoReleasedAdmin?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAdminAutoCompleted?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAutoReleasedFollowUp?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripCompletedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripCompletedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverNotedAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverNotedAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverNotedRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverNotedRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReadyRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReadyRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReadyAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReadyAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWrongVehicleAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWrongVehicleAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAvailableTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAvailableBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) requesterArrivedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) requesterArrivedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaLateTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaLateBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaMovedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaMovedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) delayDriverTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) delayDriverBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaDriverMovedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaDriverMovedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetingCommandDenied?: string;
  @IsOptional() @IsString() @MaxLength(2000) odoStageStart?: string;
  @IsOptional() @IsString() @MaxLength(2000) odoStageEnd?: string;
  @IsOptional() @IsString() @MaxLength(2000) odoFailFallback?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReadyTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReadyPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) rlate15Button?: string;
  @IsOptional() @IsString() @MaxLength(2000) rlate30Button?: string;
  @IsOptional() @IsString() @MaxLength(2000) retaCardTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) retaCardEtaLine?: string;
  @IsOptional() @IsString() @MaxLength(2000) retaCardPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardPassengersLabel?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardRequesterLabel?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardTripInstructionLabel?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardEtaLabel?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardSpecialRequestLabel?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardSharedTripHeading?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardStageNoted?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardStageReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardStageBack?: string;
  @IsOptional() @IsString() @MaxLength(2000) cardMapLink?: string;
  @IsOptional() @IsString() @MaxLength(2000) delayByRequester?: string;
  @IsOptional() @IsString() @MaxLength(2000) delayByAdmin?: string;
  @IsOptional() @IsString() @MaxLength(2000) requesterDelayConfirmText?: string;
  @IsOptional() @IsString() @MaxLength(2000) requesterDelayToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) verdictLate?: string;
  @IsOptional() @IsString() @MaxLength(2000) verdictEarly?: string;
  @IsOptional() @IsString() @MaxLength(2000) verdictOnTime?: string;
  @IsOptional() @IsString() @MaxLength(2000) requesterArrivedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowAdminSuffix?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowDriverTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowDriverNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowWaitDriverTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowWaitDriverBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowToastAlready?: string;
  @IsOptional() @IsString() @MaxLength(2000) noShowToastSent?: string;
  @IsOptional() @IsString() @MaxLength(2000) delayErrReleased?: string;
  @IsOptional() @IsString() @MaxLength(2000) delayErrNotArrived?: string;
  @IsOptional() @IsString() @MaxLength(2000) delayErrInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) errGeneric?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaErrNotStarted?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaErrOnlyForward?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaErrInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) requesterEtaMovedText?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnRequesterNoShow?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAdminCancelled?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAdminClosed?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryAdminEdited?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryWhatNumberOnly?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryWhatPhotoAndNumber?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryRejectedReasonFallback?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferrySummaryFooter?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryReturnPhotoMissing?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryReturnPhotoSamePhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryReturnPhotoOldRefused?: string;
  @IsOptional() @IsString() @MaxLength(2000) unitMinutes?: string;
  @IsOptional() @IsString() @MaxLength(2000) unitHours?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderOdoReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderOdoBack?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderNoted?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripExpiredTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripExpiredBodyAssigned?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripExpiredBodyNoCar?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripExpiredMirrorTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripExpiredMirrorBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) windowEndingRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) windowEndingRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) requestT30Title?: string;
  @IsOptional() @IsString() @MaxLength(2000) requestT30Body?: string;
  @IsOptional() @IsString() @MaxLength(2000) requesterOverdueTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) requesterOverdueBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) waitCapReachedText?: string;
  @IsOptional() @IsString() @MaxLength(2000) adminWaitCapTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) adminWaitCapBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) adminWaitCapButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) adminWaitReasonPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) adminWaitExtendedText?: string;
  @IsOptional() @IsString() @MaxLength(2000) adminWaitExtendedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaClashAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderWindowEndingDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderWindowEndingDriverTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderWindowEndingDriverBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderWindowEndingAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderWindowEndingAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaFooterNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) reminderOverdueDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) notLinkedAccount?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnSubmit?: string;
  @IsOptional() @IsString() @MaxLength(2000) btnCancel?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastExtraShown?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastExtraHidden?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastNotAuthorized?: string;
  @IsOptional() @IsString() @MaxLength(2000) dayToday?: string;
  @IsOptional() @IsString() @MaxLength(2000) dayTomorrow?: string;
  @IsOptional() @IsString() @MaxLength(2000) carHelpCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) carNoTrips?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTripStatusPending?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTripStatusApproved?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTripStatusInProgress?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTripsCancelButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelConfirm?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelDoneToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelFailedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelCannot?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelNotYours?: string;
  @IsOptional() @IsString() @MaxLength(2000) carShiftConfirm?: string;
  @IsOptional() @IsString() @MaxLength(2000) carShiftDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastStaleCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) carFormExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelledText?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCancelAlreadyToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) carUnknownFields?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWarnDateUnknown?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWarnPax?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReqDestination?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReqStart?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReqEnd?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReqPast?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastNeedMore?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastSubmitting?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastSubmitted?: string;
  @IsOptional() @IsString() @MaxLength(2000) carSubmittedText?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastSubmitFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) carSubmitError?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastNewForm?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastReturnReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastSlotUpdated?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastBadDay?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastNoPax?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastPax?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastStart?: string;
  @IsOptional() @IsString() @MaxLength(2000) carDayToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWarnPastTime?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWarnAfterClose?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnWizardTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardDestinationSet?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardDestinationAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardPickupSet?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardPickupAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardDay?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardTime?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardTimeInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardDateTimeAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardPax?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardPurpose?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardNotes?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardEtaCustomOk?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardEtaCustomAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardEtaHintHalf?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardEtaHintFull?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardHint?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardLateHint?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardQuickHint?: string;
  @IsOptional() @IsString() @MaxLength(2000) carChooserTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carChooserReturn?: string;
  @IsOptional() @IsString() @MaxLength(2000) carChooserNew?: string;
  @IsOptional() @IsString() @MaxLength(2000) carBtnReturn?: string;
  @IsOptional() @IsString() @MaxLength(2000) carBtnNew?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnTime?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnTimeInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnTimeAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnPickup?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnPickupAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnPickupAutoNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnPax?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnEta?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReturnWriteHint?: string;
  @IsOptional() @IsString() @MaxLength(2000) carDaySuffixToday?: string;
  @IsOptional() @IsString() @MaxLength(2000) carDaySuffixTomorrow?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetFormExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCancelledText?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetUnknownFields?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWarnDateUnknown?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWarnAttendees?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWarnType?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetStaleCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastStart?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastEnd?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastType?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastItOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastItOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastDriverOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastDriverOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastCancelDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastUnknownButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetReqTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetReqStart?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetReqEndUnknown?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetReqEndAfterStart?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastNeedMore?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastSubmitting?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastSubmitted?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetSubmittedText?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastSubmitFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetSubmitError?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardTitleSet?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardTitleAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardDateSet?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWizardDatePrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWizardStartPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWizardEndPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWizardAttendeesPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWizardReadyPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetWizardBadChoice?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastDate?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastAttendees?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastUndone?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetToastNothingToUndo?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardStartSet?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardStartInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardStartAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardEndSet?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardEndInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardEndAsk?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardTypeLine?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetTypeExternal?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetTypeInternal?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptNamesOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptNamesOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptItOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptItOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptDriverOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptDriverOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptServicesOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptServicesOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptExternalOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptExternalOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptNotesOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetOptNotesOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtraHint?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCardHint?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnExtraShow?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnExtraHide?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnTypeExternal?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnTypeInternal?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnItOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnItOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnDriverOn?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnDriverOff?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetBtnUndo?: string;
  @IsOptional() @IsString() @MaxLength(2000) vehConfirmText?: string;
  @IsOptional() @IsString() @MaxLength(2000) vehConfirmYes?: string;
  @IsOptional() @IsString() @MaxLength(2000) vehConfirmNo?: string;
  @IsOptional() @IsString() @MaxLength(2000) vehConfirmWrongVehicle?: string;
  @IsOptional() @IsString() @MaxLength(2000) toastAlreadyDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverReassignNotice?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverTimeChangeNotice?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverCancelledNotice?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverBindInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverBindExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverBindInUse?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverBindLinked?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetDriverCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayHeld?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayNoBack?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayMileage?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayFooter?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftOnRoad?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftDelayed?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftToday?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftBlocked?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftDistance?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyPerVehicle?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyFlagged?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryStarted?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryReturned?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryOpen?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryCorrected?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryCancelled?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerrySummary?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayHeldItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayNoBackItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayMileageItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digDayLate?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftOnRoadItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftDelayedItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftTodayItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftBlockedItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftDistanceItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digMore?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryStartedItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryReturnedItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryOpenItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryCorrectedItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryCancelledItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryOpenStatePhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryOpenStateMissing?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryOpenStateOut?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryLate?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryAuto?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryCorrectedNoReadings?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryCorrectedNoNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsReadyAssignTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsReadyAssignBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsEtaTitleClash?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsEtaTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsEtaBodyLate?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsEtaBodyOnTime?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsUpdatedItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsAssignChangedVehicle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsAssignChangedDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsAssignChangedDriverGeneric?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsAssignChangedSchedule?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsCancelTitleRequester?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsCancelTitleAdmin?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsCancelBodyRequester?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsCancelBodyAdmin?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsAdminCloseTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsAdminCloseBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripAutoCompletedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripEscalatedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripEscalatedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripEscalatedNoteReminded?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripEscalatedNoteNoTelegram?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripStartPassedBodyPending?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripStartPassedBodyApproved?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripExpiredAdminBodyAssigned?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripExpiredAdminBodyNoCar?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryStallTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryStallBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryStallPhotoMissing?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryStallNoPhoto?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementFallbackTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) procPricingTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) procItApprovedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) procItReturnedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) procItApprovedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) procCategoryCorrectedItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) poCreatedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) poApprovedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) poCreatedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) poApprovedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) poGoodsBodyCollect?: string;
  @IsOptional() @IsString() @MaxLength(2000) poGoodsBodyService?: string;
  @IsOptional() @IsString() @MaxLength(2000) poRequestCompleteBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) invCancelDefaultBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) invNotFulfilledDefaultBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) invReorderTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) invReorderBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) invReorderItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfRejectedInternalBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfReturnedDefaultBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverSubmittedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverSubmittedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverNextTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverNextBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverEscalatedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverEscalatedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverUrgentTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverUrgentBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetExpiryDriverTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetExpiryDocTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetExpiryBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetExpiryWhenExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetExpiryWhenToday?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetExpiryWhenInDays?: string;
  @IsOptional() @IsString() @MaxLength(2000) licenseExpiredTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) licenseExpiringTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) licenseExpiredBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) licenseExpiringBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavStaleTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavStaleBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavStaleAgeMore?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavStaleAgeHours?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavUnavailableTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavUnavailableBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavUnreachable?: string;
  @IsOptional() @IsString() @MaxLength(2000) tgMirrorAlertTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tgMirrorAlertBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAdminEditedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignedRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignedRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carSharedLiveRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carSharedLiveRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignmentChangedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignedDriverTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignedDriverBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTimeChangedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTimeChangedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTripCompletedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTripCompletedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) carManualCloseRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carManualCloseRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripStartingSoonTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripStartingSoonBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOdometerNotCapturedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOdometerNotCapturedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripAutoClosedAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripAutoClosedAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripWindowEndedAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripWindowEndedAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripStartPassedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripNoVehicleAssignedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripNoVehicleAssignedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripClosedUnservedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOdometerMissingTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOdometerMissingBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripServiceDueTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripServiceDueBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOverdueTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOverdueBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripReturnOverdueTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripReturnOverdueBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementNotifyTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementPriorityRaisedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyApprovedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyApprovedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyBuyingTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyBuyingBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyReadyToCollectTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyReadyToCollectBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyOutOfStockTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyOutOfStockBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyHandedOverTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyHandedOverBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyPartlyIssuedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyPartlyIssuedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyCollectionConfirmedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyCollectionConfirmedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyCancelledTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyNotFulfilledTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) lowStockAlertTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) lowStockAlertBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyStillWaitingTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyStillWaitingBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyNotCollectedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyNotCollectedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowApprovalFallbackTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowApprovalFallbackBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowApprovedIntermediateTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowApprovedIntermediateBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowApprovedAutoAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowApprovedAutoAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowApprovedFinalTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowApprovedFinalBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowRejectedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowReturnedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowWithdrawnTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowWithdrawnBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowCancelledByAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowCancelledByAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowEscalatedRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowEscalatedRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowUrgentSlaRequesterTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowUrgentSlaRequesterBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowHeadStepPassedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) workflowHeadStepPassedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) procurementPricingNeededBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) procurementPricedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) procurementPricedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) procurementCategoryCorrectedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) procurementCategoryCorrectedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) poGoodsReceivedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) poItemsArrivedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) poItemsArrivedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) poRequestCompleteTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetAbsenceTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetAbsenceBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) delegationReceivedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) delegationReceivedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignNoPerm?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignNoPermission?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignDriverHasLiveTrip?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignRequestNotFound?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignAlreadyActive?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignWrongStatus?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignWindowEnded?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) carMyTripsHeader?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignQueueEmpty?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignQueueHeader?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignQueueItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignNotAuthorizedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignBtnExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignPickVehicleToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignVehicleTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignVehicleNoAvail?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignHeldNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignPastWindowWarn?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignPickDriverTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignNoDriverButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignPickDriverToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignRequestNotFoundShort?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignRequestOrVehicleNotFound?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignNotAssignable?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignPickDriverLine?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignAssignedCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignAssignedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignFailedCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) assignFailedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaNotFoundToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaNotFoundCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaNotAuthorizedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaInvalidTime?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaSavedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) etaSavedCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) tgTestMessage?: string;
  @IsOptional() @IsString() @MaxLength(2000) tgJoinRequestTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) tgJoinRequestBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) tgUnlinkNotice?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndHandlerNotReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndChatNotLinked?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndRequestNotFound?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndAlreadyEnded?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndNotLive?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndNoPermission?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndDoneButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) openInAmsButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementCardHeading?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementCodeLine?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementAckButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementAlbumCaption?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementUnackedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementUnackedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverTimeChangeNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverCancelByAdmin?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverCancelByRequester?: string;
  @IsOptional() @IsString() @MaxLength(2000) driverCancelReason?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsCloseAdminNotice?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryStartedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) ferryStartedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRoomCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndMeetingButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetApprovedWaitRoom?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetEndReminder?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendTimeButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendBtn15?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendBtn30?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendBtn60?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendBtn120?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendChooseToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendNotReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetExtendedCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRsvpJoinButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRsvpBusyButton?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRsvpJoinedStamp?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRsvpBusyStamp?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRsvpJoinToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRsvpBusyToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetAssignedTitleChanged?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetAssignedTitleNew?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetAssignedBodyChanged?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetAssignedBodyNew?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRemovedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRemovedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetTimeChangedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetTimeChangedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCompletedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCompletedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetUnassignedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetUnassignedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetUnassignedItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCancelledByAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCancelledByAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCancelledToAdminTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetCancelledToAdminBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetItTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetItBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetApprovedTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetApprovedBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetInviteTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetInviteBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRsvpSummaryTitle?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRsvpSummaryBody?: string;
  @IsOptional() @IsString() @MaxLength(2000) bindInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) userBindInvalid?: string;
  @IsOptional() @IsString() @MaxLength(2000) userBindExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) userBindInUse?: string;
  @IsOptional() @IsString() @MaxLength(2000) userBindLinked?: string;
  @IsOptional() @IsString() @MaxLength(2000) joinAlreadyLinked?: string;
  @IsOptional() @IsString() @MaxLength(2000) joinWelcome?: string;
  @IsOptional() @IsString() @MaxLength(2000) joinApprovedUser?: string;
  @IsOptional() @IsString() @MaxLength(2000) joinApprovedDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) joinRejected?: string;
  @IsOptional() @IsString() @MaxLength(2000) joinReassigned?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackNotLinked?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackClosed?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackNotTargeted?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackAlready?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackButtonDone?: string;
  @IsOptional() @IsString() @MaxLength(2000) ackThanks?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalBtnApprove?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalBtnReject?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalShift30?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalShift60?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalBtnOpen?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalBtnAssignCar?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalApprovedCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalIntermediateCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalIntermediateToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalApprovedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalApproveFailedCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalApproveFailedToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalRejectPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalRejectPromptToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalRejectExpired?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalRejectCancelled?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalRejectedCard?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalRejectFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalOpenToast?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalShiftBadRequest?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalShiftNoPerm?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalShiftNotPending?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalShiftStale?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalShiftNotFound?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalShiftFailed?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalRequestNotFound?: string;
  @IsOptional() @IsString() @MaxLength(2000) approvalRejectNotPending?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignedDriverNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignedSharedNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignedLiveShareNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carAssignedSpecialNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carTimeChangeNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsReadyPickupNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsReadyWhen?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsReadyPax?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsReadyTypeNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsEtaReporterUser?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsEtaReporterDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsEtaVehicle?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsEtaClashNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsUpdatedFieldDestination?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsUpdatedFieldPurpose?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsUpdatedFieldPassengers?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsUpdatedFieldDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsUpdatedFieldInstructions?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsUpdatedYes?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsUpdatedNoSelfDrive?: string;
  @IsOptional() @IsString() @MaxLength(2000) carManualCloseEstimated?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsCloseKm?: string;
  @IsOptional() @IsString() @MaxLength(2000) carsCloseDistance?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripStartingSoonToday?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripStartingSoonTomorrow?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripStartingSoonDriverNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOverdueNoteNudged?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOverdueNoteStopped?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOverdueNoteNoTelegram?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOdometerMissingDriverNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOdometerMissingJoin?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOdometerMissingReady?: string;
  @IsOptional() @IsString() @MaxLength(2000) tripOdometerMissingBack?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementDefaultLabel?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementCodePart?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementUnackedSeparator?: string;
  @IsOptional() @IsString() @MaxLength(2000) announcementUnackedMore?: string;
  @IsOptional() @IsString() @MaxLength(2000) invShortageItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) invLowStockReservedNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) invReorderReservedNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) invReorderFallbackLevel?: string;
  @IsOptional() @IsString() @MaxLength(2000) invReorderCostNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) invReorderItemWordOne?: string;
  @IsOptional() @IsString() @MaxLength(2000) invReorderItemWordMany?: string;
  @IsOptional() @IsString() @MaxLength(2000) supplyDayPlural?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfUrgentNextNotified?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfUrgentLastApprover?: string;
  @IsOptional() @IsString() @MaxLength(2000) wfApproverRoleFallback?: string;
  @IsOptional() @IsString() @MaxLength(2000) procPricingItem?: string;
  @IsOptional() @IsString() @MaxLength(2000) procPricingListSeparator?: string;
  @IsOptional() @IsString() @MaxLength(2000) poRequestCompleteAssets?: string;
  @IsOptional() @IsString() @MaxLength(2000) poListNone?: string;
  @IsOptional() @IsString() @MaxLength(2000) poDocFallback?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetAbsenceFullDay?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetAbsenceHalfDay?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetAbsenceMorning?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetAbsenceEvening?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetAbsenceReasonNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) fleetAbsenceClashNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) licenseDayPlural?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavMetaVersion?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavMetaDefinitions?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavMetaDate?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavMetaSeparator?: string;
  @IsOptional() @IsString() @MaxLength(2000) clamavStalePartsSuffix?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRoomLocationNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetRoomCardLocation?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetTimeChangeNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) meetDriverPhoneNote?: string;
  @IsOptional() @IsString() @MaxLength(2000) tgJoinWhoSeparator?: string;
  @IsOptional() @IsString() @MaxLength(2000) tgJoinUsername?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackVehicle?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackDriverLower?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackVehicleLower?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackRequester?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackCar?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackNoDriver?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackVehicleWord?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackUnknown?: string;
  @IsOptional() @IsString() @MaxLength(2000) fallbackDash?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklySummary?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyPerKm?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyLitres?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyPartKm?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyPartFuel?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyPartLitres?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyPartPerKm?: string;
  @IsOptional() @IsString() @MaxLength(2000) digWeeklyFlag?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftEtaSuffix?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftDriverSuffix?: string;
  @IsOptional() @IsString() @MaxLength(2000) digShiftReasonFallback?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryOutFor?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryCorrectedReadings?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryTripOne?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryTripMany?: string;
  @IsOptional() @IsString() @MaxLength(2000) digFerryTop?: string;
  @IsOptional() @IsString() @MaxLength(2000) carCardEnd?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWizardDatePrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWizardStartPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWizardEndPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWizardPaxPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWizardReadyPrompt?: string;
  @IsOptional() @IsString() @MaxLength(2000) carBtnUndo?: string;
  @IsOptional() @IsString() @MaxLength(2000) carBtnChangeEta?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastUndone?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastNothingToUndo?: string;
  @IsOptional() @IsString() @MaxLength(2000) carToastEnd?: string;
  @IsOptional() @IsString() @MaxLength(2000) carWarnStartTooLate?: string;
  @IsOptional() @IsString() @MaxLength(2000) carReqPax?: string;
}

class MessageRetentionDto {
  @IsOptional() @IsInt() @Min(15) @Max(1440) infoTtlMinutes?: number;
  @IsOptional() @IsInt() @Min(120) @Max(240) digestTtlMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1440) actionTtlMinutes?: number;
}

class TelegramConfigDto {
  @IsOptional() @IsString() @MaxLength(255) botToken?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(255) webUrl?: string;
  @IsOptional() @IsInt() @Min(5) @Max(120) carFormTtlMinutes?: number;
  @IsOptional() @ValidateNested() @Type(() => MessageRetentionDto) messageRetention?: MessageRetentionDto;
  @IsOptional() @ValidateNested() @Type(() => OdoRejectDto) odoReject?: OdoRejectDto;
  @IsOptional() @ValidateNested() @Type(() => DriverTemplatesDto) driverTemplates?: DriverTemplatesDto;
}

class TelegramTestDto {
  @IsString() chatId!: string;
}

class RestoreDriverTemplateDto {
  @IsString() @MaxLength(64) versionId!: string;
}

class EmailConfigDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(255) host?: string;
  @IsOptional() @IsInt() @Min(1) @Max(65535) port?: number;
  @IsOptional() @IsBoolean() secure?: boolean;
  @IsOptional() @IsString() @MaxLength(255) user?: string;
  @IsOptional() @IsString() @MaxLength(512) password?: string;
  @IsOptional() @IsString() @MaxLength(255) from?: string;
  @IsOptional() @IsArray() types?: string[];
  @IsOptional() @IsBoolean() notifyRequesterOnIntermediate?: boolean;
}

class EmailTestDto {
  @IsString() to!: string;
}

class JoinApproveDto {
  @IsOptional() @IsString() userId?: string;
  @IsOptional() @IsString() driverId?: string;
}

class TimetableDto {
  @IsString() fullStart!: string;
  @IsString() fullEnd!: string;
  @IsString() morningStart!: string;
  @IsString() morningEnd!: string;
  @IsString() eveningStart!: string;
  @IsString() eveningEnd!: string;
  @IsOptional() @IsArray() workDays?: number[];
}

class FleetOdoStartDto {
  /** YYYY-MM-DD, or null/omitted to clear it. */
  @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Pick a valid date (YYYY-MM-DD)' }) date?: string | null;
}

class FleetBufferDto {
  /** Hand-back buffer in minutes (0–240). */
  @IsInt() @Min(0) @Max(240) minutes!: number;
}

class FleetStaleReturnDto {
  /** W7 — minutes after effective return end before a live ride reads overdue (0–1440). */
  @IsInt() @Min(0) @Max(1440) minutes!: number;
}

class FerryAutoReleaseTimeDto {
  /** §13 — HH:mm (24-hour, Asia/Yangon), e.g. 05:00. */
  @IsString() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'Cutoff time must be HH:mm (24-hour), for example 05:00' }) time!: string;
}

@ApiTags('settings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('settings')
export class SettingsController {
  constructor(private ldap: LdapService, private holidays: HolidaysService, private timetable: TimetableService, private telegramConfig: TelegramConfigService, private emailConfig: EmailConfigService, private emailTransport: EmailTransportService, private deliveries: NotificationDeliveriesService, private clamavHealth: ClamavHealthService) {}

  /** Read-only ClamAV definition version/date/age — ADMINISTRATION and SYSTEM_ADMIN only. */
  @Roles(RoleName.SYSTEM_ADMIN, RoleName.ADMINISTRATION)
  @Get('clamav-health')
  getClamavHealth() {
    return this.clamavHealth.getHealth();
  }

  /** Company Time Table — office hours used by leave/absence windows. */
  @Get('timetable')
  getTimetable() {
    return this.timetable.get();
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Put('timetable')
  setTimetable(@Body() dto: TimetableDto, @Req() req) {
    return this.timetable.update(dto as Partial<CompanyTimetable>, { userId: req.user.id, username: req.user.username });
  }

  /** §13 — daily ferry auto-release cutoff (HH:mm, Asia/Yangon; default 05:00). */
  @Get('ferry-auto-release-time')
  async getFerryAutoReleaseTime() {
    return { time: await this.timetable.ferryAutoReleaseTime() };
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Put('ferry-auto-release-time')
  async setFerryAutoReleaseTime(@Body() dto: FerryAutoReleaseTimeDto, @Req() req) {
    const time = await this.timetable.setFerryAutoReleaseTime(dto.time, { userId: req.user.id, username: req.user.username });
    return { time };
  }

  /** Fleet hand-back buffer (minutes) — "likely free from ~end + buffer" on the fleet card. */
  @Get('fleet-buffer')
  getFleetBuffer() {
    return this.timetable.fleetBufferMinutes();
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Put('fleet-buffer')
  async setFleetBuffer(@Body() dto: FleetBufferDto, @Req() req) {
    const minutes = await this.timetable.setFleetBufferMinutes(dto.minutes, { userId: req.user.id, username: req.user.username });
    return { minutes };
  }

  /** W7 — stale-return threshold (minutes after effective end; default 240). */
  @Get('fleet-stale-return')
  async getFleetStaleReturn() {
    return { minutes: await this.timetable.staleReturnAfterMinutes() };
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Put('fleet-stale-return')
  async setFleetStaleReturn(@Body() dto: FleetStaleReturnDto, @Req() req) {
    const minutes = await this.timetable.setStaleReturnAfterMinutes(dto.minutes, { userId: req.user.id, username: req.user.username });
    return { minutes };
  }

  /** The day real fleet use started — Odometer gaps never compare earlier readings. */
  @Get('fleet-odometer-start')
  async getFleetOdoStart() {
    return { date: await this.timetable.odometerStartDate() };
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Put('fleet-odometer-start')
  async setFleetOdoStart(@Body() dto: FleetOdoStartDto, @Req() req) {
    const date = await this.timetable.setOdometerStartDate(dto.date ?? null, { userId: req.user.id, username: req.user.username });
    return { date };
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('ad')
  getAd() {
    return this.ldap.getConfig();
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Patch('ad')
  setAd(@Body() dto: AdConfigDto) {
    return this.ldap.setConfig(dto as Partial<AdConfig>);
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('ad/test')
  testAd(@Body() dto: TestConnectionDto) {
    // unsaved form values take precedence so the admin can test before saving
    const cfg: Partial<AdConfig> = {
      url: dto.url,
      baseDn: dto.baseDn,
      bindDn: dto.bindDn,
      bindPassword: dto.bindPassword,
    };
    return this.ldap.testConnection(
      dto.url ? (cfg as AdConfig) : undefined,
    );
  }

  /** Public-holiday list for a year (all authenticated users — used by the meeting calendar). */
  @Get('holidays/:year')
  getHolidays(@Param('year') year: string) {
    return this.holidays.list(Number(year));
  }

  /** Replace the public-holiday list for a year (System Admin). */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Put('holidays/:year')
  setHolidays(@Param('year') year: string, @Body() dto: HolidayListDto, @Req() req) {
    return this.holidays.update(Number(year), dto.holidays ?? [], { userId: req.user.id, username: req.user.username });
  }

  // ---------------- Telegram (driver notifications) ----------------

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('telegram')
  getTelegram() {
    return this.telegramConfig.getConfig();
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Patch('telegram')
  setTelegram(@Body() dto: TelegramConfigDto, @Req() req) {
    return this.telegramConfig.setConfig(dto as Partial<TelegramConfig>, { userId: req.user.id, username: req.user.username });
  }

  /** Driver Messages change log: who changed wording, when, and the wording before that change. */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('telegram/driver-templates/history')
  driverTemplateHistory() {
    return this.telegramConfig.getDriverTemplateHistory();
  }

  /** Restore the wording that existed before a history entry (logged as a new change). */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('telegram/driver-templates/restore')
  async restoreDriverTemplate(@Body() dto: RestoreDriverTemplateDto, @Req() req) {
    try {
      return await this.telegramConfig.restoreDriverTemplateVersion(dto.versionId, { userId: req.user.id, username: req.user.username });
    } catch (e) {
      throw new ConflictException((e as Error).message);
    }
  }

  /** Send a Telegram test message to the given chat id (admin pastes their own chat id). */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('telegram/test')
  testTelegram(@Body() dto: TelegramTestDto) {
    return this.telegramConfig.sendTest(dto.chatId.trim());
  }

  // ---------------- Email notifications (P3-4, Req 17 / ND-5) ----------------

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('email')
  getEmail() {
    return this.emailConfig.getConfig();
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Patch('email')
  setEmail(@Body() dto: EmailConfigDto, @Req() req) {
    return this.emailConfig.setConfig(dto as Partial<EmailConfig>, { userId: req.user.id, username: req.user.username });
  }

  /** Send a test email (Settings -> Notifications) to prove host/credentials. */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('email/test')
  testEmail(@Body() dto: EmailTestDto) {
    return this.emailTransport.sendTest(dto.to.trim());
  }

  /** Outbox queue counts (PENDING/SENT/FAILED) for the admin diagnostics view. */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('email/deliveries/counts')
  emailDeliveryCounts() {
    return this.deliveries.counts();
  }

  /** Recent outbox rows — who got queued, sent, or exhausted retries. */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('email/deliveries')
  listEmailDeliveries(@Query('limit') limit?: string) {
    return this.deliveries.recent(limit ? Number(limit) : 50);
  }

  // ---------------- Telegram join requests (draft → approve) ----------------

  /** Counts per status for the Joins tab badges (not capped by the list limit). */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('telegram/joins/counts')
  joinCounts() {
    return this.telegramConfig.joinCounts();
  }

  /** Telegram users who /start-ed the bot, waiting for approval. */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('telegram/joins')
  listJoins(@Query('status') status?: string, @Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.telegramConfig.listJoins(status, { q, page: page ? Number(page) : undefined, pageSize: pageSize ? Number(pageSize) : undefined });
  }

  /** Bind-history timeline for one chat (who held it, when, who decided). */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('telegram/chats/:chatId/history')
  chatHistory(@Param('chatId') chatId: string) {
    return this.telegramConfig.chatHistory(chatId);
  }

  /** Approve a join draft — bind the chat to the picked system user or driver. */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('telegram/joins/:id/approve')
  async approveJoin(@Req() req, @Param('id') id: string, @Body() dto: JoinApproveDto) {
    const actor = { userId: req.user.id, username: req.user.username };
    try {
      return await this.telegramConfig.approveJoin(id, { userId: dto.userId, driverId: dto.driverId }, actor);
    } catch (e) {
      throw new ConflictException((e as Error).message);
    }
  }

  /** Reject a join draft. */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('telegram/joins/:id/reject')
  async rejectJoin(@Req() req, @Param('id') id: string) {
    try {
      return await this.telegramConfig.rejectJoin(id, { userId: req.user.id, username: req.user.username });
    } catch (e) {
      throw new ConflictException((e as Error).message);
    }
  }

  /** Re-assign an approved join's chat to another system user or driver (fix wrong assign). */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('telegram/joins/:id/reassign')
  async reassignJoin(@Req() req, @Param('id') id: string, @Body() dto: JoinApproveDto) {
    try {
      return await this.telegramConfig.reassignJoin(id, { userId: dto.userId, driverId: dto.driverId }, { userId: req.user.id, username: req.user.username });
    } catch (e) {
      throw new ConflictException((e as Error).message);
    }
  }

  /** Release an approved chat from its holder — the join flips back to PENDING. */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('telegram/joins/:id/unbind')
  async unbindJoin(@Req() req, @Param('id') id: string) {
    try {
      return await this.telegramConfig.unbindJoinChat(id, { userId: req.user.id, username: req.user.username });
    } catch (e) {
      throw new ConflictException((e as Error).message);
    }
  }

  /** Permanently delete a join request from the list (PENDING/REJECTED/SUPERSEDED only). */
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Delete('telegram/joins/:id')
  async deleteJoin(@Req() req, @Param('id') id: string) {
    try {
      return await this.telegramConfig.deleteJoin(id, { userId: req.user.id, username: req.user.username });
    } catch (e) {
      throw new ConflictException((e as Error).message);
    }
  }
}
