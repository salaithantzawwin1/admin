import { Module, OnModuleInit } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WorkflowModule, WorkflowService } from '../workflow/workflow.module';
import { TelegramModule } from '../telegram/telegram.module';
import { TelegramService } from '../telegram/telegram.service';
import { MeetingRoomsController } from './meeting-rooms.controller';
import { MeetingRoomsService } from './meeting-rooms.service';
import { TelegramMeetingActionsService } from './telegram-meeting-actions.service';

@Module({
  imports: [AuthModule, WorkflowModule, TelegramModule],
  controllers: [MeetingRoomsController],
  providers: [MeetingRoomsService, TelegramMeetingActionsService],
})
export class MeetingRoomsModule implements OnModuleInit {
  constructor(
    private rooms: MeetingRoomsService,
    private workflow: WorkflowService,
    private telegram: TelegramService,
    private meetingActions: TelegramMeetingActionsService,
  ) {}

  /** Requester-initiated cancel of an approved meeting → module cleanup + notifications. */
  onModuleInit() {
    this.workflow.registerCancelHook('MEETING_ROOM_REQUEST', (requestId, actor) =>
      this.rooms.adminCancel(requestId, 'Cancelled by requester', actor),
    );
    // participants are invited when the request is submitted
    this.workflow.registerSubmitHook('MEETING_ROOM_REQUEST', (requestId, actor) =>
      this.rooms.notifyParticipantsOnSubmit(requestId, actor),
    );
    // participants can view the request page
    this.workflow.registerViewerHook('MEETING_ROOM_REQUEST', (requestId) =>
      this.rooms.participantUserIds(requestId),
    );
    // final approval → tell IT (itAssist) and drivers (reservedDriver) they are needed
    this.workflow.registerFinalApproveHook('MEETING_ROOM_REQUEST', (requestId) =>
      this.rooms.notifySupportTeams(requestId),
    );
    // 🏁 Telegram "End meeting" card button (mtgend:<requestId>) — same wired
    // ref pattern as cars' approvals/etaRef, avoiding a module cycle.
    this.telegram.meetingEndRef = {
      complete: (requestId, actor) => this.rooms.complete(requestId, actor),
      canComplete: (requestId, actor) => this.rooms.canComplete(requestId, actor),
    };
    // ⏱ Telegram Extend Time card (mtgx:) — same service auth/conflict rules
    this.telegram.meetingExtendRef = {
      extend: (requestId, minutes, actor) => this.rooms.extendMeeting(requestId, minutes, actor),
      canExtend: (requestId, actor) => this.rooms.canExtend(requestId, actor),
    };
    // 📩 Invitation Join / Busy buttons (mtgr:)
    this.telegram.meetingRsvpRef = {
      respond: (requestId, actor, rsvp) => this.rooms.respondToInvite(requestId, actor, rsvp),
    };
    // 📅 /meeting form (mtgf:*) — same card-form pattern as /car, wired here
    // so it can call MeetingRoomsService.create without a module cycle.
    this.meetingActions.wire();
  }
}
