import { Module, forwardRef } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { AssetsController } from './assets.controller';
import { AssetsService } from './assets.service';
import { PurchaseOrdersModule } from '../procurement/purchase-orders.module';

// Asset photos are buffered in memory (bounded to 5 MB) so the file signature
// can be checked before anything is written to the uploads volume.
@Module({
  // forwardRef: AssetsService.update() re-runs the PR completion check
  // (P3-6 review) — PurchaseOrdersService already depends on AssetsService.
  imports: [MulterModule.register({ storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }), forwardRef(() => PurchaseOrdersModule)],
  controllers: [AssetsController],
  providers: [AssetsService],
  // receiving (GRN) auto-registers the fixed assets it delivers
  exports: [AssetsService],
})
export class AssetsModule {}
