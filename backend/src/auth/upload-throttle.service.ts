import { CanActivate, ExecutionContext, HttpException, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import { AuditService } from '../audit/audit.service';

/**
 * Per-user upload throttle: a rolling hourly request count and a rolling daily
 * byte quota. Multipart uploads on every route pass through the global guard,
 * which runs after authentication and permission checks but before Multer
 * buffers the file.
 *
 * Limits are configuration, in the environment:
 *   UPLOAD_RATE_LIMIT_PER_HOUR  default 30; 0 disables the count window
 *   UPLOAD_QUOTA_MB_PER_DAY     default 200; 0 disables the byte window
 *
 * Byte accounting uses the request Content-Length (the multipart body size,
 * an upper bound that includes the small form overhead). When a client uses a
 * chunked body with no length, the guard charges a conservative 5 MB + 64 KB
 * so the quota cannot be bypassed by omitting the header.
 */
const COUNT_WINDOW_MS = 60 * 60 * 1000;
const BYTE_WINDOW_MS = 24 * 60 * 60 * 1000;
const FALLBACK_BODY_BYTES = 5 * 1024 * 1024 + 64 * 1024;
const DEFAULT_UPLOAD_RATE_PER_HOUR = 30;
const DEFAULT_UPLOAD_QUOTA_MB_PER_DAY = 200;

interface UploadLimits {
  countPerHour: number;
  bytesPerDay: number;
}

function envNonNegativeInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function uploadLimits(): UploadLimits {
  return {
    countPerHour: envNonNegativeInt('UPLOAD_RATE_LIMIT_PER_HOUR', DEFAULT_UPLOAD_RATE_PER_HOUR),
    bytesPerDay: envNonNegativeInt('UPLOAD_QUOTA_MB_PER_DAY', DEFAULT_UPLOAD_QUOTA_MB_PER_DAY) * 1024 * 1024,
  };
}

export interface UploadDecision {
  allowed: boolean;
  scope?: 'count' | 'bytes';
  limit?: number;
  retryAfterSec?: number;
}

interface ByteEvent {
  at: number;
  bytes: number;
}

interface Entry {
  countTimes: number[];
  byteEvents: ByteEvent[];
}

@Injectable()
export class UploadThrottleService {
  private entries = new Map<string, Entry>();
  private lastSweep = Date.now();

  /** Hash the user id so raw account ids are not kept in memory unnecessarily. */
  private key(userId: string): string {
    return crypto.createHash('sha256').update(userId).digest('hex').slice(0, 32);
  }

  private sweep(now: number) {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [k, e] of this.entries) {
      e.countTimes = e.countTimes.filter((t) => now - t < COUNT_WINDOW_MS);
      e.byteEvents = e.byteEvents.filter((b) => now - b.at < BYTE_WINDOW_MS);
      if (e.countTimes.length === 0 && e.byteEvents.length === 0) this.entries.delete(k);
    }
  }

  /** Atomically check and record one upload attempt for this user. */
  consume(userId: string, bodyBytes: number): UploadDecision {
    const now = Date.now();
    this.sweep(now);
    const { countPerHour, bytesPerDay } = uploadLimits();
    if (countPerHour === 0 && bytesPerDay === 0) return { allowed: true };

    const k = this.key(userId);
    const e = this.entries.get(k) ?? { countTimes: [], byteEvents: [] };
    e.countTimes = countPerHour > 0 ? e.countTimes.filter((t) => now - t < COUNT_WINDOW_MS) : [];
    e.byteEvents = bytesPerDay > 0 ? e.byteEvents.filter((b) => now - b.at < BYTE_WINDOW_MS) : [];
    const usedBytes = e.byteEvents.reduce((sum, b) => sum + b.bytes, 0);

    if (countPerHour > 0 && e.countTimes.length >= countPerHour) {
      const oldest = e.countTimes[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + COUNT_WINDOW_MS - now) / 1000));
      this.entries.set(k, e);
      return { allowed: false, scope: 'count', limit: countPerHour, retryAfterSec };
    }

    const charge = Number.isFinite(bodyBytes) && bodyBytes > 0 ? Math.floor(bodyBytes) : FALLBACK_BODY_BYTES;
    if (bytesPerDay > 0 && usedBytes + charge > bytesPerDay) {
      // How long until enough of the oldest bytes leave the 24 h window?
      let freed = usedBytes;
      let retryMs = BYTE_WINDOW_MS;
      for (const b of e.byteEvents) {
        freed -= b.bytes;
        if (freed + charge <= bytesPerDay) {
          retryMs = b.at + BYTE_WINDOW_MS - now;
          break;
        }
      }
      const retryAfterSec = Math.max(1, Math.ceil(retryMs / 1000));
      this.entries.set(k, e);
      return { allowed: false, scope: 'bytes', limit: bytesPerDay, retryAfterSec };
    }

    if (countPerHour > 0) e.countTimes.push(now);
    if (bytesPerDay > 0 && charge > 0) e.byteEvents.push({ at: now, bytes: charge });
    this.entries.set(k, e);
    return { allowed: true };
  }
}

/** A mutating multipart request is an upload (there are no non-upload multipart routes). */
export function isMultipartUpload(req: any): boolean {
  const method = String(req?.method ?? '').toUpperCase();
  if (!['POST', 'PUT', 'PATCH'].includes(method)) return false;
  const contentType = String(req?.headers?.['content-type'] ?? '').toLowerCase();
  return contentType.startsWith('multipart/form-data');
}

@Injectable()
export class UploadThrottleGuard implements CanActivate {
  private readonly logger = new Logger(UploadThrottleGuard.name);

  constructor(private throttle: UploadThrottleService, private audit: AuditService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest();
    if (!isMultipartUpload(req)) return true;
    // Unauthenticated requests are refused by JwtAuthGuard before this guard;
    // keep the guard harmless if a future public multipart route is added.
    const user = req.user;
    if (!user?.id) return true;

    const rawLength = Number(req.headers?.['content-length']);
    const bodyBytes = Number.isFinite(rawLength) && rawLength > 0 ? Math.floor(rawLength) : FALLBACK_BODY_BYTES;
    const decision = this.throttle.consume(user.id, bodyBytes);
    if (decision.allowed) return true;

    const retry = decision.retryAfterSec ?? 60;
    const res = http.getResponse();
    res.setHeader?.('Retry-After', String(retry));
    await this.audit.log({
      userId: user.id,
      username: user.username ?? user.id,
      action: 'UPLOAD_RATE_LIMITED',
      module: 'SECURITY',
      severity: 'WARNING',
      newValue: {
        scope: decision.scope,
        limit: decision.limit,
        retryAfterSec: retry,
        contentLength: bodyBytes,
        path: req.path ?? req.url ?? null,
      },
    });

    const message =
      decision.scope === 'bytes'
        ? `Upload quota reached (${Math.round((decision.limit ?? 0) / (1024 * 1024))} MB per day) — try again in ${retry}s`
        : `Upload limit reached (${decision.limit ?? 0} files per hour) — try again in ${retry}s`;
    this.logger.warn(`Upload blocked for ${user.username ?? user.id}: ${decision.scope}`);
    throw new HttpException(
      { statusCode: 429, error: 'Too Many Requests', message, scope: decision.scope, retryAfterSec: retry },
      429,
    );
  }
}
