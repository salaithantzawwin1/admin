import { AnchorHTMLAttributes, ImgHTMLAttributes, MouseEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';

/**
 * <img>/<a> cannot send an Authorization header, so a media URL has to carry
 * its proof of identity itself: a short-lived (60s), single-use ticket minted
 * by POST /auth/media-ticket (which DOES use the header) — never the session
 * JWT, which would be copied into access logs, history and Referer headers.
 *
 * A ticket is only good for a minute, which is shorter than a page stays open,
 * so two things keep a link working:
 *   - the href is re-minted shortly before it would expire, which covers
 *     middle-click, "open in new tab" and the context menu;
 *   - a plain left click mints a fresh one and follows THAT, so a tab left open
 *     for an hour still downloads on the first click instead of a 401.
 */
const TTL_MS = 60_000;
/** Re-mint while the page is open, leaving room for the request to land. */
const REFRESH_AFTER_MS = TTL_MS - 15_000;
/** A ticket older than this is not worth spending on a click. */
const TRUST_FOR_MS = 30_000;

const mint = (path: string) =>
  api<{ url: string }>('/auth/media-ticket', { method: 'POST', body: { path } }).then((res) => res.url);

export interface MediaTicket {
  url: string | null;
  /** when `url` was minted — anything older than the TTL must not be used */
  mintedAt: number;
  /** mint another one in place (no blank frame while it loads) */
  refresh: () => void;
}

/**
 * The ticket for one path, kept fresh while the component is mounted.
 * `attempt` re-mints on demand (a failed image load), `refresh()` does the same
 * without clearing the current URL.
 */
export function useMediaTicket(path: string | null | undefined, attempt = 0): MediaTicket {
  const [ticket, setTicket] = useState<{ url: string | null; mintedAt: number; path: string | null }>({
    url: null,
    mintedAt: 0,
    path: null,
  });
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = useCallback(() => setRefreshKey((n) => n + 1), []);

  useEffect(() => {
    if (!path) {
      setTicket({ url: null, mintedAt: 0, path: null });
      return;
    }
    let alive = true;
    // a URL minted for another file must not be shown, not even for a frame
    setTicket((prev) => (prev.path === path ? prev : { url: null, mintedAt: 0, path }));
    mint(path)
      .then((url) => {
        if (alive) setTicket({ url, mintedAt: Date.now(), path });
      })
      .catch(() => {
        /* stays empty — the next mount/refresh mints again */
      });
    return () => {
      alive = false;
    };
  }, [path, attempt, refreshKey]);

  // the page can sit open far longer than a ticket lives
  useEffect(() => {
    if (!ticket.url) return;
    const id = window.setTimeout(refresh, REFRESH_AFTER_MS);
    return () => window.clearTimeout(id);
  }, [ticket.url, ticket.mintedAt, refresh]);

  return { url: ticket.url, mintedAt: ticket.mintedAt, refresh };
}

/** The URL alone, for call sites that render it themselves. */
export function useMediaUrl(path: string | null | undefined, attempt = 0): string | null {
  return useMediaTicket(path, attempt).url;
}

type TicketImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & { path: string | null | undefined };

/** <img> pointed at a freshly minted ticket URL; retries once with a new ticket. */
export function TicketImg({ path, className, onError, ...rest }: TicketImgProps) {
  const [attempt, setAttempt] = useState(0);
  const { url: src, refresh } = useMediaTicket(path, attempt);
  const triedRef = useRef(false);
  // a new path starts a new budget of retries
  useEffect(() => {
    triedRef.current = false;
    setAttempt(0);
  }, [path]);
  if (!src) return <span className={className} aria-hidden="true" />;
  return (
    <img
      {...rest}
      className={className}
      src={src}
      onError={(e) => {
        onError?.(e);
        if (!triedRef.current) {
          triedRef.current = true;
          setAttempt(1);
        } else {
          refresh();
        }
      }}
    />
  );
}

type TicketLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  path: string | null | undefined;
  children?: ReactNode;
};

/**
 * <a> for a download / "open original".
 *
 * Left click: mint a new ticket and follow that, so the age of the page does
 * not matter. Modified clicks (new tab/window, middle button) cannot wait for a
 * POST, so they keep the href — which the refresh timer keeps valid.
 */
export function TicketLink({ path, children, onClick, ...rest }: TicketLinkProps) {
  const { url: href, mintedAt, refresh } = useMediaTicket(path);
  const [busy, setBusy] = useState(false);

  const handleClick = async (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || !path) return;
    const plainClick = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
    if (!plainClick) {
      // the browser opens the href itself; leave a fresh one behind for next time
      refresh();
      return;
    }
    e.preventDefault();
    if (href && Date.now() - mintedAt < TRUST_FOR_MS) {
      // young enough to spend, and the browser can follow it normally
      window.location.assign(href);
      refresh();
      return;
    }
    setBusy(true);
    try {
      window.location.assign(await mint(path));
    } catch {
      if (href) window.location.assign(href);
    } finally {
      setBusy(false);
      refresh();
    }
  };

  return (
    <a
      {...rest}
      href={href ?? undefined}
      aria-disabled={href || busy ? undefined : true}
      aria-busy={busy || undefined}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}
