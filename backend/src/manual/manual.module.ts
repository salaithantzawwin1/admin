import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { AttachmentsModule } from '../attachments/attachments.module';
import { ManualController } from './manual.controller';
import { ManualService } from './manual.service';

/**
 * User Manual: read page for every signed-in user, `manual.manage` for the
 * editor and the chapters screen. Screenshots reuse AttachmentsService, so the
 * manual owns its own upload route and does not need `attachments.use`.
 * AuditModule is global.
 */
@Module({
  imports: [AttachmentsModule, MulterModule.register({})],
  controllers: [ManualController],
  providers: [ManualService],
  exports: [ManualService],
})
export class ManualModule {}
