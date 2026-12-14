import { Global, Module } from '@nestjs/common';
import { TelegramModule } from '../telegram/telegram.module';
import { NotificationsService } from './notifications.service';
import { NotificationsController } from './notifications.controller';
import { NotificationDeliveriesService } from './notification-deliveries.service';
import { EmailConfigService } from './email-config.service';
import { EmailTransportService } from './email-transport';

@Global()
@Module({
  imports: [TelegramModule],
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationDeliveriesService, EmailConfigService, EmailTransportService],
  exports: [NotificationsService, NotificationDeliveriesService, EmailConfigService, EmailTransportService],
})
export class NotificationsModule {}
