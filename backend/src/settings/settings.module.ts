import { Module, forwardRef } from '@nestjs/common';
import { TelegramModule } from '../telegram/telegram.module';
import { LdapService } from './ldap.service';
import { HolidaysService } from './holidays.service';
import { TimetableService } from './timetable.service';
import { TelegramConfigService } from './telegram-config.service';
import { ClamavHealthService } from './clamav-health.service';
import { ClamavAlertsService } from './clamav-alerts.service';
import { SettingsController } from './settings.controller';

@Module({
  imports: [forwardRef(() => TelegramModule)],
  providers: [LdapService, HolidaysService, TimetableService, TelegramConfigService, ClamavHealthService, ClamavAlertsService],
  controllers: [SettingsController],
  exports: [LdapService, HolidaysService, TimetableService],
})
export class SettingsModule {}
