import { Injectable } from '@nestjs/common';
import * as net from 'net';
import { clamavEnabled } from '../util/upload-security';

export type ClamavHealthStatus = 'ok' | 'warning' | 'stale' | 'disabled' | 'unavailable';

export interface ClamavHealth {
  enabled: boolean;
  status: ClamavHealthStatus;
  version: string | null;
  definitionVersion: string | null;
  definitionDate: string | null;
  ageSeconds: number | null;
  checkedAt: string;
  message?: string;
}

export interface ParsedClamavVersion {
  version: string;
  definitionVersion: string;
  definitionDate: string;
  definitionTimestamp: number;
}

const WARNING_AFTER_HOURS = 24;
const STALE_AFTER_HOURS = 48;
const CACHE_MS = 5 * 60 * 1000;
const FAILURE_CACHE_MS = 30 * 1000;
const PROBE_TIMEOUT_MS = 3000;

const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

/** Parse clamd's VERSION reply: "ClamAV 1.5.5/28216/Sat Dec 19 06:27:06 2026". */
export function parseClamavVersion(line: string): ParsedClamavVersion | null {
  const text = line.replace(/\0/g, '').trim();
  const m = /^ClamAV\s+([^/\s]+)\/(\d+)\/([A-Za-z]{3})\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(text);
  if (!m) return null;
  const month = MONTHS[m[4]];
  if (month === undefined) return null;
  const year = Number(m[9]);
  const day = Number(m[5]);
  const ts = Date.UTC(year, month, day, Number(m[6]), Number(m[7]), Number(m[8]));
  const d = new Date(ts);
  if (
    !Number.isFinite(ts) ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    version: m[1],
    definitionVersion: m[2],
    definitionDate: d.toISOString(),
    definitionTimestamp: ts,
  };
}

export function clamavAgeStatus(ageSeconds: number): 'ok' | 'warning' | 'stale' {
  if (ageSeconds <= WARNING_AFTER_HOURS * 3600) return 'ok';
  if (ageSeconds <= STALE_AFTER_HOURS * 3600) return 'warning';
  return 'stale';
}

interface ProbeResult {
  ok: boolean;
  parsed?: ParsedClamavVersion;
  message?: string;
}

@Injectable()
export class ClamavHealthService {
  private cache: { at: number; ttlMs: number; probe: ProbeResult } | null = null;
  private inflight: Promise<{ probe: ProbeResult; checkedAt: string }> | null = null;

  private probe(): Promise<ProbeResult> {
    const host = process.env.CLAMAV_HOST || 'clamav';
    const portRaw = Number(process.env.CLAMAV_PORT ?? 3310);
    const port = Number.isFinite(portRaw) && portRaw > 0 ? portRaw : 3310;
    return new Promise<ProbeResult>((resolve) => {
      const socket = net.createConnection({ host, port });
      let response = '';
      let settled = false;
      const finish = (result: ProbeResult) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(PROBE_TIMEOUT_MS, () =>
        finish({ ok: false, message: 'Virus scanner did not answer in time' }),
      );
      socket.on('error', () =>
        finish({ ok: false, message: 'Virus scanner is not reachable' }),
      );
      socket.on('close', () => {
        if (!settled) finish({ ok: false, message: 'Virus scanner closed the connection without a reply' });
      });
      socket.on('connect', () => socket.write('zVERSION\0'));
      socket.on('data', (chunk) => {
        response += chunk.toString('utf8');
        if (!response.includes('\0')) return;
        const parsed = parseClamavVersion(response.split('\0')[0]);
        if (parsed) finish({ ok: true, parsed });
        else finish({ ok: false, message: 'Could not read the virus definition date' });
      });
    });
  }

  private async currentProbe(now: number): Promise<{ probe: ProbeResult; checkedAt: string }> {
    if (this.cache && now - this.cache.at < this.cache.ttlMs) {
      return { probe: this.cache.probe, checkedAt: new Date(this.cache.at).toISOString() };
    }
    if (!this.inflight) {
      this.inflight = this.probe()
        .then((probe) => {
          const at = Date.now();
          this.cache = { at, ttlMs: probe.ok ? CACHE_MS : FAILURE_CACHE_MS, probe };
          return { probe, checkedAt: new Date(at).toISOString() };
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  async getHealth(): Promise<ClamavHealth> {
    const now = Date.now();
    if (!clamavEnabled()) {
      return {
        enabled: false,
        status: 'disabled',
        version: null,
        definitionVersion: null,
        definitionDate: null,
        ageSeconds: null,
        checkedAt: new Date(now).toISOString(),
        message: 'Virus scanning is disabled in this environment',
      };
    }
    const { probe, checkedAt } = await this.currentProbe(now);
    if (!probe.ok || !probe.parsed) {
      return {
        enabled: true,
        status: 'unavailable',
        version: null,
        definitionVersion: null,
        definitionDate: null,
        ageSeconds: null,
        checkedAt,
        message: probe.message ?? 'Virus scanner is not reachable',
      };
    }
    const ageSeconds = Math.max(0, Math.floor((now - probe.parsed.definitionTimestamp) / 1000));
    return {
      enabled: true,
      status: clamavAgeStatus(ageSeconds),
      version: probe.parsed.version,
      definitionVersion: probe.parsed.definitionVersion,
      definitionDate: probe.parsed.definitionDate,
      ageSeconds,
      checkedAt,
    };
  }
}
