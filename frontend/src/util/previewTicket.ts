import { api } from '../api';

/**
 * Editor preview tickets (Step D15-16, ANNOUNCEMENTS_RICH_TEXT_PLAN).
 *
 * The editor shows stored pictures that sit behind the session header an
 * <img> cannot send, so every stored path is swapped for a short-lived
 * media-ticket URL before display. The swap must be reversible: the stored
 * body keeps only the plain path
 * (/api/attachments/<uuid>/download), and a ticketed URL in the body would
 * be dropped by the sanitizer on save.
 *
 * One registry for the whole app — the manual editor and the announcements
 * editor both resolve through here, so a save in either place strips every
 * ticket back to its path.
 */

/** Ticketed URL we minted for display → the stored path it points at. */
const ticketed = new Map<string, string>();

/** Mint a 60-second, single-use ticket URL for one stored attachment path. */
export async function mintPreviewUrl(path: string): Promise<string> {
  const res = await api<{ url: string }>('/auth/media-ticket', {
    method: 'POST',
    body: { path },
  });
  ticketed.set(res.url, path);
  return res.url;
}

/** The stored path a ticketed preview URL was minted for, if known. */
export function previewPathFor(url: string): string | undefined {
  return ticketed.get(url);
}

/**
 * Swap ticketed preview URLs (editor DOM) back to stored attachment paths,
 * and drop the data-src-path markers the editor leaves behind. Stored paths
 * pass through untouched, so this is safe to run on any body before save.
 */
export function restoreStoredPaths(html: string): string {
  if (!html || !ticketed.size) return html;
  // Parse inert (DOMParser), never a live div: setting img.src on a
  // detached clone still fetches the bare path (401) even though the
  // clone is never inserted. setAttribute does not fetch; the swapped
  // paths only enter the saved body as plain strings.
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const img of doc.querySelectorAll('img')) {
    const path = ticketed.get(img.getAttribute('src') ?? '') ?? img.dataset?.srcPath;
    if (path) {
      img.setAttribute('src', path);
      img.removeAttribute('data-src-path');
    }
  }
  doc.querySelectorAll('[data-src-path]').forEach((el) => el.removeAttribute('data-src-path'));
  return doc.body.innerHTML;
}
