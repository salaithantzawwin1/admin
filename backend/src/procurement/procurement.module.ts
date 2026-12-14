import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WorkflowModule } from '../workflow/workflow.module';
import { ProcurementController } from './procurement.controller';
import { ProcurementService } from './procurement.service';
import { ProcurementSettingsService } from './procurement-settings.service';
import { OrgModule } from '../org/org.module';

@Module({
  imports: [AuthModule, WorkflowModule, OrgModule],
  controllers: [ProcurementController],
  providers: [ProcurementService, ProcurementSettingsService],
  exports: [ProcurementService, ProcurementSettingsService],
})
export class ProcurementModule {}
