import { Module } from '@nestjs/common';
import { ManualController } from './manual.controller';
import { ManualService } from './manual.service';

/**
 * User Manual (Phase 1): read-only page for every signed-in user, plus the
 * `manual.manage`-guarded save endpoint the Phase 2 editor will call.
 * AuditModule is global, so AuditService injects without an import here.
 */
@Module({
  controllers: [ManualController],
  providers: [ManualService],
  exports: [ManualService],
})
export class ManualModule {}
