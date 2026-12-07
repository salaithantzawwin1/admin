import { AnchorHTMLAttributes, ImgHTMLAttributes, KeyboardEvent, MouseEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';

/**
 * <img>/<a> cannot send an Authorization header, so a media URL has to carry
 * its proof of identity itself: a short-lived (60s), single-use ticket minted
 * by POST /auth/media-ticket (which DOES use the header) — never the session
 * JWT, which would be copied into access logs, history and Referer headers.
 *
 * A ticket is only good for a minute, which is shorter than a page stays open,
 * so nothing is minted in the background: the link is left alone until the user
 * shows intent (hover, keyboard focus, context menu, middle button). A plain
 * click or an Enter on a fresh ticket is not intercepted at all — the browser
 * follows the href itself — and only a ticket near the end of its life is
 * replaced before navigating. A page that is merely open therefore sends no
 * ticket requests.
 */
const TTL_MS = 60_000;
/** At this age a ticket is too close to expiry to be worth a click or a new tab. */
const STALE_AFTER_MS = TTL_MS - 15_000;

/** true when the ticket may still be spent (fresh enough to be worth using) */
const usable = (ticket: { mintedAt: number } | null): boolean =>
  !!ticket && Date.now() - ticket.mintedAt < STALE_AFTER_MS;

const mint = (path: string) =>
  api<{ url: string }>('/auth/media-ticket', { method: 'POST', body: { path } }).then((res) => res.url);

interface MediaTicket {
  url: string | null;
  /** when `url` was minted — anything older than the TTL must not be used */
  mintedAt: number;
  /** mint another one in place (no blank frame while it loads) */
  refresh: () => void;
}

/**
 * The ticket for one path, minted once per mount and re-minted on demand.
 * `attempt` re-mints (a failed image load), `refresh()` does the same without
 * clearing the current URL. There is deliberately no timer: a ticket that is
 * never used costs nothing, and a link mints when the user reaches for it.
 */
function useMediaTicket(path: string | null | undefined, attempt = 0): MediaTicket {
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

  return { url: ticket.url, mintedAt: ticket.mintedAt, refresh };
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
 * Nothing is minted while the link just sits there. Hover, focus, the context
 * menu and the middle button mint one so the browser has a usable href for
 * "open in new tab"; a plain left click or Enter on a fresh ticket is left
 * entirely to the browser. A ticket that is near its expiry (or spent, or
 * missing) makes the click, or the Enter, mint a new one and navigate to it —
 * so a keyboard user who tabs to the link and hits Enter before the first mint
 * has landed still gets the file on that first attempt.
 */
export function TicketLink({
  path,
  children,
  onClick,
  onPointerEnter,
  onPointerDown,
  onFocus,
  onKeyDown,
  onContextMenu,
  ...rest
}: TicketLinkProps) {
  const [ticket, setTicket] = useState<{ url: string; mintedAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  // one POST at a time per link: focus and a fast Enter share the same request
  const inflight = useRef<Promise<string> | null>(null);

  // a ticket is bound to one path — never offer it for another file
  useEffect(() => {
    setTicket(null);
    inflight.current = null;
  }, [path]);

  const mintOnce = useCallback((): Promise<string> | null => {
    if (!path) return null;
    if (!inflight.current) {
      inflight.current = mint(path).finally(() => {
        inflight.current = null;
      });
    }
    return inflight.current;
  }, [path]);

  /** mint only when there is no usable href left (one POST per intent, not per tick) */
  const ensureHref = useCallback(() => {
    if (!path || usable(ticket)) return;
    mintOnce()
      ?.then((url) => setTicket({ url, mintedAt: Date.now() }))
      .catch(() => {
        /* the click path mints again; a hover has no way to report failure */
      });
  }, [path, ticket, mintOnce]);

  /** the ticket is stale or missing: mint one and follow it */
  const navigateFresh = useCallback(async () => {
    const pending = mintOnce();
    if (!pending) return;
    setBusy(true);
    try {
      window.location.assign(await pending);
    } catch {
      if (ticket) window.location.assign(ticket.url);
    } finally {
      setBusy(false);
      // single use: the href that was just followed is dead
      setTicket(null);
    }
  }, [ticket, mintOnce]);

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || !path) return;
    const plainClick = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
    if (!plainClick) {
      // the browser opens the href itself — keep one ready for the next attempt
      ensureHref();
      return;
    }
    if (usable(ticket)) {
      // fresh enough: no preventDefault, no redirect — the browser follows the
      // href exactly like any other link. The backend accepts a ticket once, so
      // drop it after the default action has read it (a timer cannot run sooner).
      window.setTimeout(() => setTicket(null), 0);
      return;
    }
    e.preventDefault();
    void navigateFresh();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLAnchorElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || !path) return;
    // Enter on an <a> with no href does nothing at all, and the mint that focus
    // started may not have landed yet — so it is handled here instead
    if (e.key !== 'Enter') return;
    if (usable(ticket)) return; // the browser activates the link itself
    e.preventDefault();
    void navigateFresh();
  };

  return (
    <a
      {...rest}
      href={ticket?.url}
      // no href until the user reaches for it, and an <a> without one is dropped
      // from the tab order — keep the link reachable; focusing it mints the
      // ticket that Enter then follows
      tabIndex={ticket ? undefined : 0}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onPointerEnter={(e) => {
        ensureHref();
        onPointerEnter?.(e);
      }}
      onPointerDown={(e) => {
        // middle button: the browser opens a tab before any async work can land,
        // so make sure a usable href is already there
        if (e.button === 1) ensureHref();
        onPointerDown?.(e);
      }}
      onFocus={(e) => {
        ensureHref();
        onFocus?.(e);
      }}
      onKeyDown={handleKeyDown}
      onContextMenu={(e) => {
        ensureHref();
        onContextMenu?.(e);
      }}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}
