import { Module, OnModuleInit } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { RolesGuard } from './auth/roles.decorator';
import { PermissionsGuard } from './auth/permissions.guard';
import { UploadThrottleGuard } from './auth/upload-throttle.service';
import { UsersModule } from './users/users.module';
import { OrgModule } from './org/org.module';
import { AuditModule } from './audit/audit.module';
import { NumberingModule } from './numbering/numbering.module';
import { NotificationsModule } from './notifications/notifications.module';
import { EventsModule } from './events/events.module';
import { AttachmentsModule } from './attachments/attachments.module';
import { TelegramModule } from './telegram/telegram.module';
import { WorkflowModule, WorkflowService } from './workflow/workflow.module';
import { FleetModule } from './fleet/fleet.module';
import { CarsModule } from './cars/cars.module';
import { MeetingRoomsModule } from './meeting-rooms/meeting-rooms.module';
import { InventoryModule } from './inventory/inventory.module';
import { AnnouncementsModule } from './announcements/announcements.module';
import { ManualModule } from './manual/manual.module';
import { MessagesModule } from './messages/messages.module';
import { SuppliersModule } from './suppliers/suppliers.module';
import { LicensesModule } from './licenses/licenses.module';
import { ProcurementModule } from './procurement/procurement.module';
import { PurchaseOrdersModule } from './procurement/purchase-orders.module';
import { InvoicesModule } from './procurement/invoices.module';
import { PaymentsModule } from './procurement/payments.module';
import { BudgetModule, BudgetService } from './budget/budget.module';
import { AssetsModule } from './assets/assets.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { SpendingModule } from './spending/spending.module';
import { PettyCashModule } from './pettycash/pettycash.module';
import { ReportsModule } from './reports/reports.module';
import { SettingsModule } from './settings/settings.module';
import { BackupModule } from './backup/backup.module';
import { HealthController } from './health/health.controller';
import { BuildController } from './health/build.controller';
import { ServerStatsController } from './health/server-stats.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env'] }),
    // single scheduler instance for every @Cron in the app — feature modules
    // previously each called forRoot(), creating redundant registries
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    UsersModule,
    OrgModule,
    AuditModule,
    NumberingModule,
    NotificationsModule,
    EventsModule,
    AttachmentsModule,
    WorkflowModule,
    FleetModule,
    CarsModule,
    SettingsModule,
    MeetingRoomsModule,
    InventoryModule,
    AnnouncementsModule,
    ManualModule,
    MessagesModule,
    SuppliersModule,
    LicensesModule,
    ProcurementModule,
    PurchaseOrdersModule,
    InvoicesModule,
    PaymentsModule,
    BudgetModule,
    AssetsModule,
    MaintenanceModule,
    SpendingModule,
    PettyCashModule,
    ReportsModule,
    TelegramModule,
    BackupModule,
  ],
  controllers: [HealthController, BuildController, ServerStatsController],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_GUARD, useClass: UploadThrottleGuard },
  ],
})
export class AppModule implements OnModuleInit {
  constructor(
    private workflow: WorkflowService,
    private budget: BudgetService,
  ) {}

  /** R7 §9 — wire the PR-submit budget validation into the approval engine. */
  onModuleInit() {
    this.workflow.registerBudgetHook(this.budget);
  }
}
