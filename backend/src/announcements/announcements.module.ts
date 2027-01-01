import { Module, OnModuleInit } from '@nestjs/common';
import { TelegramModule } from '../telegram/telegram.module';
import { TelegramService } from '../telegram/telegram.service';
import { AnnouncementsController } from './announcements.controller';
import { AnnouncementsService } from './announcements.service';

/**
 * Announcements + Telegram integration: the Acknowledge button on requiresAck notice
 * cards needs the audience check from AnnouncementsService, so the service is
 * handed to TelegramService at bootstrap (announcementsRef).
 */
@Module({
  imports: [TelegramModule],
  controllers: [AnnouncementsController],
  providers: [AnnouncementsService],
})
export class AnnouncementsModule implements OnModuleInit {
  constructor(
    private readonly announcements: AnnouncementsService,
    private readonly telegram: TelegramService,
  ) {}

  onModuleInit() {
    this.telegram.announcementsRef = this.announcements;
    // Subscriber messages land in `telegram_inbound_messages` before the poll
    // loop routes them (plan §6 / P4). The hook is insert-only: the update still
    // runs through every existing flow, and the row is labelled afterwards.
    this.telegram.inbound = {
      capture: (input) => this.announcements.captureInbound(input),
      markHandled: (id, handledBy) => this.announcements.markHandled(id, handledBy),
    };
  }
}
