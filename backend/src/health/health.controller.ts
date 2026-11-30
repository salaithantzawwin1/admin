import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.module';
import { Public } from '../auth/public.decorator';
import { uploadsHealth } from './uploads-guard';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private prisma: PrismaService) {}

  @Public()
  @Get()
  async health() {
    let db = 'up';
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      db = 'down';
    }
    // Where the uploads actually live: 'ephemeral' means no volume is mounted and
    // the files will vanish on the next recreate (see uploads-guard.ts).
    const uploads = await uploadsHealth(this.prisma);
    return {
      status: 'ok',
      app: 'ams-backend',
      version: process.env.APP_VERSION || '0.0.0',
      env: process.env.APP_ENV || 'development',
      db,
      uploads,
      time: new Date().toISOString(),
    };
  }
}
