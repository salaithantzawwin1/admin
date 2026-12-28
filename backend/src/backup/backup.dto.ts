import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const BACKUP_WEEKDAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;

export const BACKUP_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class BackupRetentionDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  local_days?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  nas_days?: number;
}

export class UpdateNasConfigDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** UNC share path or smb:// input; the service normalizes it to //host/share. */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  share_path?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  mount_point?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  domain?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  username?: string;

  /** Omitted or empty keeps the existing password. Never returned by the API. */
  @IsOptional()
  @IsString()
  @MaxLength(256)
  password?: string;
}

export class UpdateBackupSwitchesDto {
  @IsOptional()
  @IsBoolean()
  keep_local?: boolean;

  @IsOptional()
  @IsBoolean()
  verify_after_upload?: boolean;
}

export class UpdateBackupConfigDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateNasConfigDto)
  nas?: UpdateNasConfigDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateBackupSwitchesDto)
  backup?: UpdateBackupSwitchesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => BackupRetentionDto)
  retention?: BackupRetentionDto;
}

export class DailyScheduleDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsString()
  @Matches(BACKUP_TIME_RE, { message: 'time must be HH:MM (00:00–23:59)' })
  time?: string;

  @IsOptional()
  @IsIn(['database'], { message: 'daily backup type must be database' })
  type?: 'database';
}

export class WeeklyScheduleDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsIn(BACKUP_WEEKDAYS, { message: 'day must be a weekday name' })
  day?: (typeof BACKUP_WEEKDAYS)[number];

  @IsOptional()
  @IsString()
  @Matches(BACKUP_TIME_RE, { message: 'time must be HH:MM (00:00–23:59)' })
  time?: string;

  @IsOptional()
  @IsIn(['database+code'], { message: 'weekly backup type must be database+code' })
  type?: 'database+code';
}

export class UpdateBackupScheduleDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => DailyScheduleDto)
  daily?: DailyScheduleDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => WeeklyScheduleDto)
  weekly?: WeeklyScheduleDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => BackupRetentionDto)
  retention?: BackupRetentionDto;
}

export class RunBackupDto {
  @IsOptional()
  @IsIn(['database', 'database+code'], {
    message: 'content must be database or database+code',
  })
  content?: 'database' | 'database+code';
}
