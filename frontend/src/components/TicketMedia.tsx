import { AnchorHTMLAttributes, ImgHTMLAttributes, ReactNode, useEffect, useState } from 'react';
import { api } from '../api';

/**
 * <img>/<a> cannot send an Authorization header, so a media URL has to carry
 * its proof of identity itself. It carries a short-lived (60s), single-use
 * ticket minted by POST /auth/media-ticket (which DOES use the header) — never
 * the session JWT, which would be copied into access logs, history and Referer
 * headers. One ticket per rendered element: the first request consumes it.
 */
export function useMediaUrl(path: string | null | undefined): string | null {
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
  }, [path]);
  return url;
}

type TicketImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & { path: string | null | undefined };

/** <img> pointed at a freshly minted ticket URL. */
export function TicketImg({ path, className, ...rest }: TicketImgProps) {
  const src = useMediaUrl(path);
  if (!src) return <span className={className} aria-hidden="true" />;
  return <img {...rest} className={className} src={src} />;
}

type TicketLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  path: string | null | undefined;
  children?: ReactNode;
};

/** <a> pointed at a freshly minted ticket URL (download / open original). */
export function TicketLink({ path, children, ...rest }: TicketLinkProps) {
  const href = useMediaUrl(path);
  return (
    <a {...rest} href={href ?? undefined} aria-disabled={href ? undefined : true}>
      {children}
    </a>
  );
}
