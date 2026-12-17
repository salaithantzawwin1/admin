import { Module } from '@nestjs/common';
import { BudgetModule } from '../budget/budget.module';
import { AssetReportsController, ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

/** R7 — procurement reports + budget-vs-actual, and Phase 5 IT asset reports. */
@Module({
  imports: [BudgetModule],
  controllers: [ReportsController, AssetReportsController],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsModule {}
