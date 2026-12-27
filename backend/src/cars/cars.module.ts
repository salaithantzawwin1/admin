import { Module, OnApplicationBootstrap, OnModuleInit } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { AuthModule } from '../auth/auth.module';
import { TelegramModule } from '../telegram/telegram.module';
import { TelegramService } from '../telegram/telegram.service';
import { WorkflowModule, WorkflowService } from '../workflow/workflow.module';
import { SettingsModule } from '../settings/settings.module';
import { FleetComplianceModule } from '../fleet/compliance.module';
import { OrgModule } from '../org/org.module';
import { CarsController } from './cars.controller';
import { CarsService } from './cars.service';
import { TripRemindersService } from './trip-reminders.service';
import { TelegramCarActionsService } from './telegram-car-actions.service';
import { OdometerReaderService } from './odometer-reader.service';
import { OdometerCaptureService } from './odometer-capture.service';
import { FerryController } from './ferry.controller';
import { FerryService } from './ferry.service';
import { OdometerGapsController } from './odometer-gaps.controller';
import { OdometerGapsService } from './odometer-gaps.service';
import { OdometerIssuesController } from './odometer-issues.controller';
import { OdometerIssuesService } from './odometer-issues.service';
import { FerryTelegramService } from './ferry-telegram.service';
import { FerryRemindersService } from './ferry-reminders.service';
import { OdometerSevenSegService } from './odometer-7seg/seven-seg.service';
import { OdometerTrainingController } from './odometer-7seg/training.controller';

export { CarsService } from './cars.service';

@Module({
  imports: [
    AuthModule,
    TelegramModule,
    WorkflowModule,
    SettingsModule,
    // DepartmentHeadsService — a department manager may ack a car request
    OrgModule,
    FleetComplianceModule,
    // odometer photos are sniffed in memory before anything is written
    MulterModule.register({ storage: memoryStorage() }),
  ],
  controllers: [CarsController, OdometerTrainingController, FerryController, OdometerGapsController, OdometerIssuesController],
  providers: [
    CarsService,
    TripRemindersService,
    TelegramCarActionsService,
    OdometerSevenSegService,
    OdometerReaderService,
    OdometerCaptureService,
    FerryService,
    FerryTelegramService,
    // P7 — the two §11 notifications (stall card, 17:40 digest)
    FerryRemindersService,
    OdometerGapsService,
    OdometerIssuesService,
  ],
  exports: [CarsService],
})
export class CarsModule implements OnModuleInit, OnApplicationBootstrap {
  constructor(
    private cars: CarsService,
    private workflow: WorkflowService,
    private tgActions: TelegramCarActionsService,
    private telegram: TelegramService,
    private ocr: OdometerReaderService,
    private ferryTg: FerryTelegramService,
  ) {
    // 🛣️ the driver's Telegram photo + kilo lands on the same capture path the
    // Administration panel uses (validation, evidence photo, audit trail)
    this.telegram.odoRef = {
      capture: (assignmentId, data, actor) => this.cars.captureOdometer(assignmentId, data, data.photo, actor),
    };
    // Phase 6: requester ETA extensions run the shared window-clash check.
    this.telegram.windowConflictRef = {
      checkWindowConflicts: (startDate, endDate) => this.cars.checkWindowConflicts(startDate, endDate),
    };
    // 🔧 driver's Report Issue button on the Telegram card → waiting replacement
    this.telegram.issueRef = {
      report: (requestId, reason, actor, details) => this.cars.reportIssue(requestId, { reason, ...(details ?? {}) }, actor),
    };
    // 🏁 Phase C: old driver's Telegram Back at Office photo + km for the swapped-out car
    this.telegram.legReturnRef = {
      returnLeg: (legId, data, actor) => this.cars.returnOldLeg(legId, { endOdoKm: data.endOdoKm, photo: data.photo }, actor),
    };
    // 🤝 driver handover cards: new driver Take Over, previous driver Hand Over
    this.telegram.handoverRef = {
      takeOver: (legId, actor, data) => this.cars.takeOver(legId, actor, data),
      acknowledge: (legId, actor) => this.cars.acknowledgeHandover(legId, actor),
    };
    // 🛣️ OCR shadow read (docs/ODOMETER_OCR_PLAN.md): every photo the bot keeps is
    // handed to the reader, which only stores what it saw. Nothing downstream
    // depends on it — no key, no internet or a provider outage changes nothing.
    this.telegram.odoPhotoRef = {
      afterStore: (assignmentId, photo) => void this.ocr.readAndRecord(assignmentId, photo),
    };
    // B-R4: a requester edit while the request is still pending refreshes the
    // approver cards, so nobody acts on a stale window/destination.
    this.cars.onCarRequestEdited = (requestId) => this.tgActions.offerApprovalButtons(requestId);
  }

  /** Requester-initiated cancel of an approved car request → module cleanup + notifications. */
  onModuleInit() {
    // origin='requester' so the audit action and the bell wording do not blame
    // Administration for a cancellation the requester made themselves
    this.workflow.registerCancelHook('CAR_REQUEST', (requestId, actor) =>
      this.cars.adminCancelApproved(requestId, 'Cancelled by requester', actor, 'requester'),
    );

    // Status mirroring: CarRequest.status now follows request_documents.status on
    // EVERY workflow transition (submit → PENDING_APPROVAL, approve → APPROVED,
    // reject → REJECTED, return → DRAFT, cancel → CANCELLED). Previously the
    // workflow engine never touched CarRequest.status, so approved bookings sat
    // at DRAFT forever and every CarRequest.status-based query missed them.
    // Module-specific actions (assign/release/trip/admin-cancel) keep writing both
    // sides explicitly as before. Availability/clash/fleet-overview queries use the
    // mirrored status — single source of truth, one place to fix.
    this.workflow.registerStatusMirror('CAR_REQUEST', (requestId, status, tx) =>
      tx.carRequest.update({ where: { requestId }, data: { status } }).then(() => undefined),
    );

    // Final approval → the dispatcher's queue must light up immediately. The
    // approval path itself only rings the requester's bell, so without this the
    // trip waited for the "start time passed, no vehicle" nudge hours later.
    this.workflow.registerFinalApproveHook('CAR_REQUEST', (requestId) =>
      this.cars.notifyReadyToAssign(requestId),
    );

    // Viewer: the requester's department manager may OPEN a car request they
    // neither own nor approve — they are the ones asked for the optional ack.
    // Their eligibility is exactly managerAckUserIds() (same query the
    // manager-ack endpoint authorizes with), so the grant can never outgrow it.
    this.workflow.registerViewerHook('CAR_REQUEST', (requestId) => this.cars.managerAckViewerIds(requestId));
  }

  /** Telegram approve/assign surface — wires into the Telegram poll loop. */
  onApplicationBootstrap() {
    this.tgActions.wire();
    // 🚐 /ferry — the driver's Telegram entry to the ferry service (P3)
    this.ferryTg.wire();
  }
}
