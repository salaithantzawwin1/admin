import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SpendingController } from './spending.controller';
import { SpendingService } from './spending.service';

// Numbering + audit modules are @Global() — services inject directly.
// AuthModule supplies PermissionsService for the per-part permission check.
@Module({
  imports: [AuthModule],
  controllers: [SpendingController],
  providers: [SpendingService],
})
export class SpendingModule {}
