import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';

/**
 * Short-lived, single-use tickets for media URLs.
 *
 * An <img>/<a> cannot send an Authorization header, so the browser has to put
 * its proof of identity in the URL itself. A session JWT there is wrong: URLs
 * are written to nginx access logs, browser history and Referer headers, and a
 * JWT lives for hours. A ticket is instead:
 *   - minted over an authenticated POST (the JWT stays in a header),
 *   - bound to ONE path (it cannot fetch anything else),
 *   - valid for 60 seconds and consumed by its first use,
 * so a leaked line in a log is worthless by the time anyone reads it.
 */
/**
 * The exact request paths a ticket may be minted for (E(24-25)). A ticket is
 * a signed-in user's proof in a URL, so minting is limited to the media
 * endpoints the browser actually loads as <img>/<a>: attachment files
 * (download, and the planned docs/raw ticket paths of step D), message
 * photos, and inventory item images. Anything else is refused — a ticket
 * mint must never become a way to fetch an arbitrary API route without the
 * Authorization header. The MediaTicketDto regex stays the first check;
 * this list is the second.
 */
export const TICKET_PATH = /^\/api\/(attachments\/[0-9a-fA-F-]{36}\/(download|docs|raw)|messages\/[0-9a-fA-F-]{36}\/photo|inventory\/items\/[0-9a-fA-F-]{36}\/image)$/;

/** True when a media ticket may be minted for `path` (see TICKET_PATH). */
export function isTicketPath(path: unknown): boolean {
  return typeof path === 'string' && TICKET_PATH.test(path);
}
const TTL_MS = 60_000;
const MAX_TICKETS = 2000;

interface Ticket {
  userId: string;
  /** exact request path the ticket was minted for, e.g. /api/attachments/<id>/download */
  path: string;
  expires: number;
}

@Injectable()
export class MediaTicketService {
  /**
   * One store per process. The guard is instantiated in EVERY module that
   * guards a route (each `@UseGuards(JwtAuthGuard)` resolves its own copy), so
   * injecting this service would mean providing it in all of them — the store
   * has to be shared anyway, or a ticket minted by the controller would be
   * invisible to the guard that redeems it.
   *
   * LIMIT (decision 3, ANNOUNCEMENTS_RICH_TEXT_PLAN): the store is in-memory
   * and per-process, so a ticket minted by one backend instance can only be
   * redeemed inside that same instance. This is accepted while exactly one
   * backend instance serves the app. If the backend is ever scaled to more
   * than one instance, this store must move to a shared place (Redis or the
   * database) before that change — otherwise media links will fail at random.
   */
  static readonly shared = new MediaTicketService();

  private readonly logger = new Logger(MediaTicketService.name);
  private tickets = new Map<string, Ticket>();
  private lastSweep = Date.now();

  /** Mint a ticket for `path` — the caller has already been authenticated. */
  issue(userId: string, path: string): { url: string; expiresAt: string } {
    this.sweep();
    if (this.tickets.size >= MAX_TICKETS) this.tickets.clear(); // bounded — tickets are seconds-long
    const ticket = crypto.randomBytes(24).toString('base64url');
    const expires = Date.now() + TTL_MS;
    this.tickets.set(ticket, { userId, path, expires });
    return {
      url: `${path}${path.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket)}`,
      expiresAt: new Date(expires).toISOString(),
    };
  }

  /**
   * Redeem a ticket for `path`. Returns the userId, or null when the ticket is
   * unknown, already used, expired, or minted for a different path. The ticket
   * is removed on the first lookup either way (single use).
   */
  consume(ticket: string, path: string): string | null {
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    this.tickets.delete(ticket);
    if (entry.expires < Date.now() || entry.path !== path) {
      this.logger.warn(`rejected media ticket for ${path} (expired or wrong path)`);
      return null;
    }
    return entry.userId;
  }

  private sweep() {
    const now = Date.now();
    if (now - this.lastSweep < 15_000) return; // at most every 15s
    this.lastSweep = now;
    for (const [key, entry] of this.tickets) if (entry.expires < now) this.tickets.delete(key);
  }
}
