import { useEffect, useState } from 'react';
import { api } from '../api';
import { Card } from './ui';

/** Shape returned by GET /api/server-stats (SYSTEM_ADMIN only). */
interface ServerStats {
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

/** CPU: green below 65%, amber 65–84%, red 85%+. */
function cpuColor(pct: number): string {
  if (pct >= 85) return '#ef4444';
  if (pct >= 65) return '#f59e0b';
  return '#10b981';
}

/** RAM: indigo below 65%, amber 65–84%, red 85%+. */
function ramColor(pct: number): string {
  if (pct >= 85) return '#ef4444';
  if (pct >= 65) return '#f59e0b';
  return '#6366f1';
}

/** Disk: red by default, amber from 65%, red again at 85%+. */
function diskColor(pct: number): string {
  if (pct >= 85) return '#ef4444';
  if (pct >= 65) return '#f59e0b';
  return '#ef4444';
}

function UsageRow({
  label,
  pct,
  color,
  subLeft,
  subRight,
}: {
  label: string;
  pct: number | null;
  color: string;
  subLeft: string;
  subRight: string;
}) {
  const width = Math.max(0, Math.min(100, pct ?? 0));
  return (
    <div>
      <div className="flex items-center justify-between text-[12px] leading-4 text-gray-500">
        <span className="truncate">{label}</span>
        <span className="font-semibold text-gray-800">{pct == null ? '—' : `${pct}%`}</span>
      </div>
      <div className="mt-1 h-[7px] w-full rounded-full bg-[#f3f4f6] overflow-hidden">
        <div
          className="h-full rounded-full transition-all duration-500"
          style={{ width: `${width}%`, background: color }}
        />
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[10px] leading-3 text-gray-400">
        <span className="truncate">{subLeft}</span>
        <span className="truncate">{subRight}</span>
      </div>
    </div>
  );
}

/**
 * Live server usage card for the Dashboard — rendered for SYSTEM_ADMIN only
 * (the caller hides it for every other role; the API itself also enforces the
 * role). Sized as one queue-card grid cell; polls every 3 s and shows "Error"
 * in the timestamp slot on failure.
 */
export function ServerStatusCard() {
  const [stats, setStats] = useState<ServerStats | null>(null);
  const [updated, setUpdated] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () => {
      api<ServerStats>('/server-stats')
        .then((r) => {
          if (!alive) return;
          setStats(r);
          setFailed(false);
          setUpdated(new Date().toLocaleTimeString());
        })
        .catch(() => {
          if (!alive) return;
          setFailed(true);
        });
    };
    load();
    const timer = setInterval(load, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  return (
    <Card className="p-4 h-full">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[13px] font-bold text-gray-800 flex items-center gap-1 min-w-0">
          <span>🖥️</span>
          <span className="truncate">Ubuntu Server Status</span>
        </div>
        <div
          className={`text-[10px] whitespace-nowrap ${
            failed ? 'text-red-600 font-medium' : 'text-gray-400'
          }`}
        >
          {failed ? 'Error' : `Updated ${updated ?? '—'}`}
        </div>
      </div>
      <div className="mt-3 space-y-2.5">
        <UsageRow
          label="CPU Usage"
          pct={stats ? stats.cpu : null}
          color={cpuColor(stats?.cpu ?? 0)}
          subLeft={stats ? `${stats.cores} cores` : '—'}
          subRight={stats ? `load ${stats.load}` : '—'}
        />
        <UsageRow
          label="Memory Usage"
          pct={stats ? stats.mem : null}
          color={ramColor(stats?.mem ?? 0)}
          subLeft={stats ? `${stats.memUsed} GB used` : '—'}
          subRight={stats ? `${stats.memTotal} GB total` : '—'}
        />
        <UsageRow
          label="Disk Usage (/)"
          pct={stats ? stats.disk : null}
          color={diskColor(stats?.disk ?? 0)}
          subLeft={stats ? `${stats.diskUsed} GB used` : '—'}
          subRight={stats ? `${stats.diskTotal} GB total` : '—'}
        />
      </div>
    </Card>
  );
}
