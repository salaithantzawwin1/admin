import {
  Body,
  Controller,
  Get,
  HttpCode,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RoleName } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import {
  RunBackupDto,
  UpdateBackupConfigDto,
  UpdateBackupScheduleDto,
} from './backup.dto';
import { BackupActor, BackupService } from './backup.service';

function actorFrom(req: any): BackupActor {
  return {
    userId: req?.user?.id ?? req?.user?.userId,
    username: req?.user?.username,
  };
}

/**
 * Backup & NAS API (Phase 2).
 *
 * Reads and writes the shared host directory BACKUP_WORK_DIR (config.json,
 * runs.jsonl, queue/) used by scripts/server/backup-job.py. GET routes are
 * open to any authenticated user (global JwtAuthGuard); all writes require
 * SYSTEM_ADMIN. The NAS password is write-only and never returned.
 */
@ApiTags('backup')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('backup')
export class BackupController {
  constructor(private readonly backup: BackupService) {}

  /** Masked config + live local/NAS status + Yangon schedule previews. */
  @Get('config')
  getConfig() {
    return this.backup.getConfig();
  }

  /** Same live status payload for the always-visible status bar. */
  @Get('status')
  getStatus() {
    return this.backup.getConfig();
  }

  @Roles(RoleName.SYSTEM_ADMIN)
  @Patch('config')
  updateConfig(@Body() dto: UpdateBackupConfigDto, @Req() req: any) {
    return this.backup.updateConfig(dto, actorFrom(req));
  }

  /** Exact schedule shape required by the UI (no preview fields). */
  @Get('schedule')
  getSchedule() {
    return this.backup.getSchedule();
  }

  @Roles(RoleName.SYSTEM_ADMIN)
  @Patch('schedule')
  updateSchedule(@Body() dto: UpdateBackupScheduleDto, @Req() req: any) {
    return this.backup.updateSchedule(dto, actorFrom(req));
  }

  /**
   * Newest runs first, with split deleted counters and error.
   * Without query parameters this keeps the legacy last-20 array. With any of
   * page / pageSize / type / status / q it returns one page
   * { items, total, page, pageSize }; filters run before pagination.
   */
  @Get('history')
  getHistory(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('type') type?: string,
    @Query('status') status?: string,
    @Query('q') q?: string,
  ) {
    if (
      page !== undefined ||
      pageSize !== undefined ||
      type !== undefined ||
      status !== undefined ||
      q !== undefined
    ) {
      const kind = type === 'daily' || type === 'weekly' || type === 'manual' ? type : undefined;
      const overall =
        status === 'success' || status === 'partial' || status === 'failed' ? status : undefined;
      return this.backup.getHistoryPage({
        page: Number(page) || 1,
        pageSize: Number(pageSize) || 20,
        type: kind,
        status: overall,
        q: q?.trim() || undefined,
      });
    }
    return this.backup.getHistory();
  }

  /**
   * Enqueue a real reachability + writability probe and wait for the host
   * scheduler tick (up to ~18s). A timeout returns 504 with the request id.
   */
  @Roles(RoleName.SYSTEM_ADMIN)
  @Post('test-connection')
  @HttpCode(200)
  testConnection() {
    return this.backup.testConnection();
  }

  /** Enqueue a manual backup (default database only); UI polls history. */
  @Roles(RoleName.SYSTEM_ADMIN)
  @Post('run')
  @HttpCode(202)
  runBackup(@Body() dto: RunBackupDto, @Req() req: any) {
    return this.backup.runBackup(dto ?? {}, actorFrom(req));
  }

  /** Reset config/schedule to defaults; clears NAS credentials, keeps presets. */
  @Roles(RoleName.SYSTEM_ADMIN)
  @Post('reset')
  @HttpCode(200)
  reset(@Req() req: any) {
    return this.backup.resetConfig(actorFrom(req));
  }
}
