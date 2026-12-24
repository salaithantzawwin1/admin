import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RoleName } from '@prisma/client';
import * as fs from 'fs';
import * as os from 'os';
import { Roles } from '../auth/roles.decorator';

const GB = 1024 ** 3;

/** Integer percentage of part/whole, clamped to 0–100 (0 when whole is empty). */
function percent(part: number, whole: number): number {
  if (!(whole > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round((part / whole) * 100)));
}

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
 * "Used" RAM the way `free` counts it: total minus MemAvailable on Linux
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
      // CPU usage over a 0.5 s window
      const first = cpuSnapshot();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const second = cpuSnapshot();
      const cpu = percent(
        second.total - first.total - (second.idle - first.idle),
        second.total - first.total,
      );

      // Memory
      const memTotalB = os.totalmem();
      const memUsedB = Math.max(0, memUsedBytes(memTotalB));

      // Disk "/" — statfs of the filesystem the backend process sees.
      // (Inside Docker this is the container's overlay on the host disk.)
      const st = fs.statfsSync('/');
      const diskTotalB = st.blocks * st.bsize;
      const diskUsedB = (st.blocks - st.bfree) * st.bsize;
      const diskAvailB = st.bavail * st.bsize;

      return {
        cpu,
        cores: os.cpus().length,
        load: os.loadavg()[0].toFixed(2),
        mem: percent(memUsedB, memTotalB),
        memUsed: (memUsedB / GB).toFixed(1),
        memTotal: Math.round(memTotalB / GB),
        disk: percent(diskUsedB, diskUsedB + diskAvailB),
        diskUsed: Math.round(diskUsedB / GB),
        diskTotal: Math.round(diskTotalB / GB),
      };
    } catch (err) {
      throw new HttpException(
        { error: (err as Error).message || 'Failed to read server stats' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}
