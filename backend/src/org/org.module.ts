import { Module } from '@nestjs/common';
import { OrgController } from './org.controller';
import { OrgService } from './org.service';
import { DepartmentHeadsService } from './department-heads.service';

@Module({
  controllers: [OrgController],
  providers: [OrgService, DepartmentHeadsService],
  // head resolution is shared by workflow approvals, the inbox and car acks
  exports: [DepartmentHeadsService],
})
export class OrgModule {}
