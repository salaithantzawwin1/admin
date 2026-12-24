import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RoleName } from '@prisma/client';
import * as fs from 'fs';
import * as os from 'os';
import { Roles } from '../auth/roles.decorator';

const GB = 1024 ** 3;

/** Aggregate CPU tick counters across every logical core. */
function cpuSnapshot(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const value of Object.values(cpu.times)) total += value;
    idle += cpu.times.idle;
  }
  return { idle, total };
}

/**
 * "Used" RAM the way `free`/psutil count it: total minus MemAvailable on Linux
 * (buffers/cache are reclaimable), falling back to free memory elsewhere.
 */
function memUsedBytes(total: number): number {
  try {
    const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (m) return total - Number(m[1]) * 1024;
  } catch {
    /* not Linux or procfs not mounted — use the portable fallback */
  }
  return total - os.freemem();
}

/**
 * Live Ubuntu server usage for the Dashboard card.
 * SYSTEM_ADMIN only — the global JwtAuthGuard still requires a session, and the
 * global RolesGuard enforces the @Roles() restriction (other roles get 403).
 */
@ApiTags('server-stats')
@Controller('server-stats')
export class ServerStatsController {
  @Roles(RoleName.SYSTEM_ADMIN)
  @Get()
  async stats() {
    try {
      // CPU usage sampled over 0.5 s (same window as psutil.cpu_percent(interval=0.5))
      const first = cpuSnapshot();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const second = cpuSnapshot();
      const deltaTotal = second.total - first.total;
      const deltaIdle = second.idle - first.idle;
      const cpu = deltaTotal > 0
        ? Math.max(0, Math.min(100, Math.round((1 - deltaIdle / deltaTotal) * 100)))
        : 0;

      // Memory
      const memTotalBytes = os.totalmem();
      const memUsed = Math.max(0, memUsedBytes(memTotalBytes));
      const mem = Math.max(0, Math.min(100, Math.round((memUsed / memTotalBytes) * 100)));

      // Disk "/" — statfs of the filesystem the backend process sees.
      // (Inside Docker this is the container's overlay on the host disk.)
      const st = fs.statfsSync('/');
      const diskTotalBytes = st.blocks * st.bsize;
      const diskUsedBytes = (st.blocks - st.bfree) * st.bsize;
      const diskAvailBytes = st.bavail * st.bsize;
      const disk = diskUsedBytes + diskAvailBytes > 0
        ? Math.max(0, Math.min(100, Math.round((diskUsedBytes / (diskUsedBytes + diskAvailBytes)) * 100)))
        : 0;

      return {
        cpu,
        cores: os.cpus().length,
        load: os.loadavg()[0].toFixed(2),
        mem,
        memUsed: (memUsed / GB).toFixed(1),
        memTotal: Math.round(memTotalBytes / GB),
        disk,
        diskUsed: Math.round(diskUsedBytes / GB),
        diskTotal: Math.round(diskTotalBytes / GB),
      };
    } catch (err) {
      throw new HttpException(
        { error: (err as Error).message || 'Failed to read server stats' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}
