import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import * as fs from 'fs';
import * as os from 'os';

const GB = 1024 ** 3;
/** Repeated requests within this window reuse the last sample (no new 0.5 s CPU read). */
const CACHE_TTL_MS = 5000;

export interface ServerStats {
  cpu: number;
  cores: number;
  load: string;
  mem: number;
  memUsed: string;
  memTotal: number;
  disk: number;
  diskUsed: number;
  diskTotal: number;
}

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

/** Take one fresh sample (CPU over a 0.5 s window). */
async function sampleServerStats(): Promise<ServerStats> {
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
}

// In-memory 5 s cache. `inflight` makes concurrent callers share one sample, so
// many clients polling the topbar never stack up 0.5 s CPU reads.
let cache: { at: number; stats: ServerStats } | null = null;
let inflight: Promise<ServerStats> | null = null;

/**
 * Live Ubuntu server usage for the topbar pills and the Dashboard card.
 * Any signed-in user may read it; anonymous requests are rejected by the
 * global JwtAuthGuard (401). The Dashboard card itself is hidden from
 * non-sysadmins in the UI only.
 */
@ApiTags('server-stats')
@Controller('server-stats')
export class ServerStatsController {
  @Get()
  async stats(): Promise<ServerStats> {
    try {
      if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.stats;
      if (!inflight) {
        inflight = sampleServerStats()
          .then((stats) => {
            cache = { at: Date.now(), stats };
            return stats;
          })
          .finally(() => {
            inflight = null;
          });
      }
      return await inflight;
    } catch (err) {
      throw new HttpException(
        { error: (err as Error).message || 'Failed to read server stats' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}
