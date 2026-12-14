import { useRef } from 'react';
import { api } from '../api';

/**
 * Read-only rich body that never asks the server for a bare attachment URL.
 *
 * A stored body holds plain paths (/api/attachments/<id>/download). The
 * browser cannot send the session header from an <img>, so a bare src always
 * fails first (a 401 in the console) before any ticket swap runs. This
 * component blanks every attachment src BEFORE the browser can fetch it, then
 * restores the src only with a freshly minted ticket URL. Until the ticket
 * lands the picture is simply absent — no request, no console error.
 *
 * Shared by the Manual reader and both Announcement readers.
 */

const ATTACHMENT_SRC = '/api/attachments/';

/** Warm the ticket POST for one stored path (the same call the editors use). */
export async function mintReaderUrl(path: string): Promise<string> {
  const res = await api<{ url: string }>('/auth/media-ticket', {
    method: 'POST',
    body: { path },
  });
  return res.url;
}

/**
 * Render sanitized HTML, minting tickets for its attachment pictures.
 *
 * The blanking must happen on first paint, so the population runs in a
 * ref callback (which fires before <img> load events settle) and again in
 * effect for later changes. Content from the server is already sanitized;
 * this only rewrites attachment <img> srcs.
 */
export function TicketedBody({
  html,
  className,
}: {
  html: string;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  const populate = (root: HTMLDivElement | null) => {
    if (!root) return;
    // One ticket per stored path. React refs fire again on every re-render
    // (and the modal re-renders with its files list), so a second call must
    // not mint again for a picture that already has its ticket — a spent
    // ticket would be fetched once more and fail.
    const minting = new Map<string, Promise<string>>();
    const shots = [...root.querySelectorAll('img')].filter((img) => {
      const src = img.getAttribute('src') ?? '';
      return src.startsWith(ATTACHMENT_SRC) && !src.includes('?ticket=');
    });
    for (const img of shots) {
      const path = img.getAttribute('src')!;
      // blank first: the bare path must never be fetched (it 401s)
      img.removeAttribute('src');
      img.dataset.srcPath = path;
      let pending = minting.get(path);
      if (!pending) {
        pending = mintReaderUrl(path);
        minting.set(path, pending);
      }
      pending
        .then((url) => {
          if (img.isConnected) img.src = url;
        })
        .catch(() => undefined);
    }
  };

  return (
    <div
      ref={(el) => {
        ref.current = el;
        populate(el);
      }}
      className={className}
      // sanitized on write (allow-list + attachment-only images)
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
