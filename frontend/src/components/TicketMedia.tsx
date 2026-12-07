import { AnchorHTMLAttributes, ImgHTMLAttributes, MouseEvent, ReactNode, useEffect, useState } from 'react';
import { api } from '../api';

/**
 * <img>/<a> cannot send an Authorization header, so a media URL has to carry
 * its proof of identity itself. It carries a short-lived (60s), single-use
 * ticket minted by POST /auth/media-ticket (which DOES use the header) — never
 * the session JWT, which would be copied into access logs, history and Referer
 * headers. A ticket is spent by the request that uses it, so anything that may
 * ask twice (a retried image load, a second download click) mints a new one.
 */
export function useMediaUrl(path: string | null | undefined, attempt = 0): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setUrl(null);
    if (!path) return;
    api<{ url: string }>('/auth/media-ticket', { method: 'POST', body: { path } })
      .then((res) => {
        if (alive) setUrl(res.url);
      })
      .catch(() => {
        /* stays empty — the next mount/refetch mints a fresh ticket */
      });
    return () => {
      alive = false;
    };
  }, [path, attempt]);
  return url;
}

type TicketImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & { path: string | null | undefined };

/** <img> pointed at a freshly minted ticket URL; retries once with a new ticket. */
export function TicketImg({ path, className, onError, ...rest }: TicketImgProps) {
  const [attempt, setAttempt] = useState(0);
  const src = useMediaUrl(path, attempt);
  // a new path starts a new budget of retries
  useEffect(() => {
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
        if (attempt === 0) setAttempt(1);
      }}
    />
  );
}

type TicketLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  path: string | null | undefined;
  children?: ReactNode;
};

/** <a> pointed at a freshly minted ticket URL (download / open original). */
export function TicketLink({ path, children, onClick, ...rest }: TicketLinkProps) {
  const [attempt, setAttempt] = useState(0);
  const href = useMediaUrl(path, attempt);
  return (
    <a
      {...rest}
      href={href ?? undefined}
      aria-disabled={href ? undefined : true}
      onClick={(e: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(e);
        // the click spends the ticket, so have the next one ready
        if (href) setAttempt((n) => n + 1);
      }}
    >
      {children}
    </a>
  );
}
