import { useEffect, useState } from 'react';
import { api, getUser } from '../api';

interface ServerStats {
  cpu: number;
  mem: number;
}

/** Pill colours: normal <65%, warn 65–84%, danger >=85%; null = not loaded yet. */
function pillColors(pct: number | null): { bg: string; text: string; dot: string } {
  if (pct == null) return { bg: '#f3f4f6', text: '#9ca3af', dot: '#9ca3af' };
  if (pct >= 85) return { bg: '#fee2e2', text: '#dc2626', dot: '#ef4444' };
  if (pct >= 65) return { bg: '#fef3c7', text: '#b45309', dot: '#f59e0b' };
  return { bg: '#f3f4f6', text: '#374151', dot: '#10b981' };
}

function Pill({ label, pct }: { label: string; pct: number | null }) {
  const c = pillColors(pct);
  return (
    <span
      style={{
        fontSize: 12,
        lineHeight: 1.2,
        padding: '4px 10px',
        borderRadius: 999,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        background: c.bg,
        color: c.text,
      }}
    >
      <span
        aria-hidden="true"
        style={{ width: 7, height: 7, borderRadius: 999, background: c.dot, flexShrink: 0 }}
      />
      {label} {pct == null ? '--%' : `${pct}%`}
    </span>
  );
}

/**
 * Compact CPU / RAM pills in the topbar, between the bell and the user name.
 * Shown to every signed-in user; hidden under 900px so the mobile header stays
 * intact. Polls every 10 s; a failed poll keeps the last known values, and a
 * first-load failure shows "--%" in grey.
 */
export function TopbarServerStats() {
  const [stats, setStats] = useState<ServerStats | null>(null);
  const loggedIn = !!getUser();

  useEffect(() => {
    if (!loggedIn) return;
    let alive = true;
    const load = () => {
      api<ServerStats>('/server-stats')
        .then((r) => {
          if (alive && typeof r.cpu === 'number' && typeof r.mem === 'number') {
            setStats({ cpu: r.cpu, mem: r.mem });
          }
        })
        .catch(() => {
          /* keep the last known values; the topbar must never break */
        });
    };
    load();
    const timer = setInterval(load, 10000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [loggedIn]);

  if (!loggedIn) return null;

  return (
    <div className="hidden min-[900px]:flex items-center gap-2" aria-label="Server usage">
      <Pill label="CPU" pct={stats ? stats.cpu : null} />
      <Pill label="RAM" pct={stats ? stats.mem : null} />
    </div>
  );
}
