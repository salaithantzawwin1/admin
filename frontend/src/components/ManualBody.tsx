import { useEffect, useRef } from 'react';
import { mintReaderUrl } from './TicketedBody';
import { toast } from './Toast';

/**
 * Page body renderer shared by the Manual reader and the Manual editor's
 * Preview tab, so both show the same DOM and the same `.rich-content` CSS.
 * An <img> cannot send the session header, so every screenshot is pointed at
 * a short-lived media ticket instead of the bare download URL.
 */

export interface HeadingEntry { id: string; text: string; level: number; }

function slugifyHeading(text: string): string {
  return text.toLowerCase().trim().replace(/[^a-z0-9\u1000-\u109f]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}


/** Strip bare attachment srcs from <img> tags so the browser never fetches
 *  (and 401s on) the unauthorized URL; the ticket minting effect restores
 *  them via data-src-path. Runs synchronously on the HTML string, before
 *  React sets innerHTML. */
function stripBareImgSrc(html: string): string {
  return html.replace(/<img([^>]*)>/gi, (tag) => {
    const srcMatch = /srcs*=s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? '') : '';
    if (!src.startsWith('/api/attachments/') || src.includes('?ticket=')) return tag;
    let out = tag.replace(/srcs*=s*(?:"[^"]*"|'[^']*')/i, '');
    if (!/data-src-paths*=/i.test(out)) {
      out = out.replace(/<img/i, `<img data-src-path="${src}"`);
    }
    return out;
  });
}

export function ManualBody({ html, highlightTerm, onHeadings, onImageClick, copyHeadingSlug }: {
  html: string;
  highlightTerm?: string;
  onHeadings?: (heads: HeadingEntry[]) => void;
  onImageClick?: (src: string, alt: string) => void;
  /** Reader page slug: adds a "copy link to this heading" button to h2/h3. */
  copyHeadingSlug?: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    // a stray text node typed while an image was selected lands inside the
    // <figure> (between <img> and <figcaption>); move it after the figure
    // so it wraps beside a floated picture instead of hiding inside it
    for (const fig of [...root.querySelectorAll('figure')]) {
      const strays: Node[] = [];
      for (const node of [...fig.childNodes]) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) strays.push(node);
      }
      if (strays.length) {
        const p = document.createElement('p');
        for (const n of strays) p.append(n.cloneNode(true));
        fig.after(p);
        for (const n of strays) n.parentNode?.removeChild(n);
      }
      // A figure can also land INSIDE a heading (<h3><figure>...</figure></h3>)
      // when the caret was in a heading at insert time. A block figure does not
      // belong inside a heading: lift it out so it renders (and floats) as a block.
      const parentTag = fig.parentElement?.tagName.toLowerCase() ?? '';
      if (/^h[1-6]$/.test(parentTag) && fig.parentElement) {
        const host = fig.parentElement;
        host.after(fig);
        if (!host.textContent?.trim() && !host.querySelector('img')) host.remove();
      }
      // A heading/paragraph typed right after the figure can land inside it,
      // wrapped in EXTRA <figcaption> elements (caret still in the caption).
      // Only that case is rescued: unwrap the extra captions and move their
      // blocks after the figure, where a floated figure still wraps text
      // beside the picture (Word-style). Bare blocks with no extra caption
      // wrapper are genuine beside-text and stay where they are.
      const caps = [...fig.querySelectorAll(':scope > figcaption')];
      if (caps.length > 1) {
        let anchor: ChildNode = fig;
        for (const extra of caps.slice(1)) {
          for (const c of [...extra.childNodes]) {
            (c as ChildNode).remove();
            if (c.nodeType === 1 && /^(h2|h3|p|div|ul|ol|li)$/i.test((c as Element).tagName)) {
              anchor.after(c);
              anchor = c;
            } else if (c.nodeType === 1 && (c as Element).tagName.toLowerCase() === 'br') {
              continue;
            } else if (c.textContent?.trim()) {
              const p = document.createElement('p');
              p.append(c.cloneNode(true));
              anchor.after(p);
              anchor = p;
            }
          }
          extra.remove();
        }
      }
    }
    // Heading anchors (#1/#6): give every h2/h3 a stable id and report them
    // to the page so the in-page TOC can highlight the visible heading.
    {
      for (const oldBtn of [...root.querySelectorAll('.heading-copy-link')]) oldBtn.remove();
      const heads: HeadingEntry[] = [];
      const seen = new Map<string, number>();
      for (const h of [...root.querySelectorAll('h2, h3')]) {
        const text = (h.textContent ?? '').trim();
        if (!text) continue;
        let id = h.id || slugifyHeading(text);
        if (!id) id = `heading-${heads.length + 1}`;
        const n = (seen.get(id) ?? 0) + 1;
        seen.set(id, n);
        if (n > 1) id = `${id}-${n}`;
        h.id = id;
        heads.push({ id, text, level: h.tagName === 'H2' ? 2 : 3 });
        // P3 #9: share one exact step with a deep link.
        if (copyHeadingSlug) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'heading-copy-link';
          btn.title = 'Copy link to this heading';
          btn.setAttribute('aria-label', `Copy link to this heading: ${text}`);
          btn.textContent = '🔗';
          btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const url = `${location.origin}/manual/${encodeURIComponent(copyHeadingSlug)}?h=${encodeURIComponent(id)}`;
            const done = () => {
              toast('Link copied — ဒီအခန်းကို တိုက်ရိုက် ပေးပို့နိုင်ပါပြီ');
              btn.textContent = '✓';
              window.setTimeout(() => { btn.textContent = '🔗'; }, 1500);
            };
            if (navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(url).then(done).catch(() => window.prompt('Copy this link', url));
            } else {
              window.prompt('Copy this link', url);
            }
          });
          h.append(btn);
        }
      }
      onHeadings?.(heads);
    }
    // Full-text highlight (#2): mark the search term inside the body.
    const term = (highlightTerm ?? '').trim();
    if (term.length >= 2) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parent = node.parentElement;
          if (!parent || parent.tagName === 'SCRIPT' || parent.tagName === 'STYLE') return NodeFilter.FILTER_REJECT;
          return node.textContent && node.textContent.toLowerCase().includes(term.toLowerCase())
            ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        },
      });
      const textNodes: Text[] = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode as Text);
      for (const node of textNodes) {
        const text = node.textContent ?? '';
        const frag = document.createDocumentFragment();
        const parts = text.split(new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'));
        for (const part of parts) {
          if (part.toLowerCase() === term.toLowerCase() && part) {
            const mark = document.createElement('mark');
            mark.className = 'manual-search-hit rounded bg-yellow-200/80 px-0.5';
            mark.textContent = part;
            frag.append(mark);
          } else if (part) frag.append(document.createTextNode(part));
        }
        node.parentNode?.replaceChild(frag, node);
      }
    }
    let alive = true;
    const shots = [...root.querySelectorAll('img')].filter((img) => {
      const src = img.getAttribute('src') ?? '';
      const stored = img.dataset.srcPath ?? '';
      // A ticketed URL (src or stored) is already display-ready: never re-mint it
      if (src.includes('?ticket=') || stored.includes('?ticket=')) return false;
      return src.startsWith('/api/attachments/') || stored.startsWith('/api/attachments/');
    });
    for (const img of shots) {
      const path = img.getAttribute('src') || img.dataset.srcPath!;
      // blank first: a bare src would be fetched (and 401) before the ticket
      // lands. The picture appears only once its ticket URL is ready.
      img.removeAttribute('src');
      img.dataset.srcPath = path;
      mintReaderUrl(path)
        .then((url) => {
          if (alive) img.src = url;
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [html, highlightTerm, onHeadings, copyHeadingSlug]);

  // Lightbox (#4): click a screenshot to view it full-size.
  useEffect(() => {
    const root = ref.current;
    if (!root || !onImageClick) return;
    const onClick = (e: MouseEvent) => {
      const img = (e.target as HTMLElement).closest('img') as HTMLImageElement | null;
      if (!img) return;
      const src = img.dataset.srcPath || img.src;
      if (src) onImageClick(src, img.alt || '');
    };
    root.addEventListener('click', onClick);
    return () => root.removeEventListener('click', onClick);
  }, [html, onImageClick]);
  return (
    <div
      ref={(el) => {
        ref.current = el;
        // blank attachment srcs on first paint, before the browser can fetch
        // the bare URL (which would 401); tickets restore them right after
        if (!el) return;
        for (const img of el.querySelectorAll('img')) {
          const src = img.getAttribute('src') ?? '';
          // Only a bare stored path is blanked before its ticket arrives. A
          // ticketed URL is display-ready: blanking it on a re-render would
          // leave the picture broken with no effect re-run to restore it.
          if (src.startsWith('/api/attachments/') && !src.includes('?ticket=')) {
            img.dataset.srcPath = src;
            img.removeAttribute('src');
          }
        }
      }}
      className="rich-content mt-4 text-[15px] leading-7 text-gray-800 [&_img]:my-3 [&_figure_img]:my-0 [&_img]:max-w-full [&_img]:rounded-lg [&_img]:ring-1 [&_img]:ring-gray-200 [overflow-wrap:anywhere]"
      // sanitized on write (allow-list + attachment-only images)
      dangerouslySetInnerHTML={{ __html: stripBareImgSrc(html) }}
    />
  );
}
