import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, hasPermission } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader } from '../components/ui';
import { ManualEditor } from '../components/ManualEditor';
import { fmtDateTime } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';
import { mintReaderUrl } from '../components/TicketedBody';
import { toast } from '../components/Toast';

/**
 * User Manual — read view for every signed-in user.
 *
 * Left: the chapter tree. Right: the page. Search runs on the server, so a
 * word inside a long page still finds its page. `manual.manage` holders also
 * see Edit (body + screenshots) and a link to the chapters screen; a DRAFT
 * page opens in preview for them and 404s for everyone else.
 */

interface TocItem {
  id: string;
  slug: string;
  parentId: string | null;
  titleEn: string;
  titleMm: string | null;
  order: number;
  children: TocItem[];
}

interface PageView {
  section: {
    id: string;
    slug: string;
    titleEn: string;
    titleMm: string | null;
    bodyHtml: string;
    updatedAt: string;
    updatedByName: string | null;
    lastCheckedAt?: string | null;
  };
  chapter: { slug: string; titleEn: string; titleMm: string | null } | null;
  prev: { slug: string; titleEn: string; titleMm: string | null } | null;
  next: { slug: string; titleEn: string; titleMm: string | null } | null;
}

interface SearchHit {
  slug: string;
  titleEn: string;
  titleMm: string | null;
  chapter: string | null;
  snippet: string;
  lastCheckedAt?: string | null;
}

const titleOf = (t: { titleEn: string; titleMm: string | null }) => t.titleMm || t.titleEn;

const BOOKMARK_KEY = 'ams_manual_bookmarks';
const FEEDBACK_KEY = 'ams_manual_feedback';

function loadBookmarks(): string[] {
  try {
    const raw = localStorage.getItem(BOOKMARK_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

function slugifyHeading(text: string): string {
  return text.toLowerCase().trim().replace(/[^a-z0-9\u1000-\u109f]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

function isStale(lastCheckedAt?: string | null): boolean {
  if (!lastCheckedAt) return true;
  const ms = Date.now() - new Date(lastCheckedAt).getTime();
  return Number.isFinite(ms) && ms > 180 * 24 * 60 * 60 * 1000;
}

interface HeadingEntry { id: string; text: string; level: number; }

/**
 * Page body. An <img> cannot send the session header, so every screenshot is
 * pointed at a short-lived media ticket (the same mechanism the announcement
 * attachments use) instead of the bare download URL.
 */
function ManualBody({ html, highlightTerm, onHeadings, onImageClick }: {
  html: string;
  highlightTerm?: string;
  onHeadings?: (heads: HeadingEntry[]) => void;
  onImageClick?: (src: string, alt: string) => void;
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
  }, [html, highlightTerm, onHeadings]);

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
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** Mark every occurrence of the term in a plain-text snippet. */
function Highlight({ text, term }: { text: string; term: string }) {
  const q = term.trim();
  if (q.length < 2) return <>{text}</>;
  const parts = text.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'));
  return (
    <>
      {parts.map((part, i) =>
        part.toLowerCase() === q.toLowerCase() ? (
          <mark key={i} className="rounded bg-yellow-200/70 px-0.5 text-gray-900">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

export default function Manual() {
  const { slug } = useParams<{ slug?: string }>();
  const navigate = useNavigate();
  const canManage = hasPermission('manual.manage');

  const [toc, setToc] = useState<TocItem[]>([]);
  const [tocError, setTocError] = useState('');
  const [page, setPage] = useState<PageView | null>(null);
  const [isDraft, setIsDraft] = useState(false);
  const [pageError, setPageError] = useState('');
  const [loading, setLoading] = useState(true);

  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);

  const contentRef = useRef<HTMLDivElement | null>(null);
  const [tocOpen, setTocOpen] = useState(false); // mobile drawer
  const [tocCollapsed, setTocCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('ams_manual_toc_collapsed') === '1'; } catch { return false; }
  });
  const toggleTocCollapsed = useCallback(() => {
    // Preserve the exact reading position. The content column start moves
    // when the grid gains/loses its 260px track, so anchoring on it still
    // shifts the scroll. Instead: remember scrollTop, flip, then restore
    // the same scrollTop after the reflow (double rAF for late layout).
    const root = document.scrollingElement;
    const before = root ? root.scrollTop : null;
    setTocCollapsed((v) => {
      const next = !v;
      try { localStorage.setItem('ams_manual_toc_collapsed', next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
    if (before !== null && root) {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (Math.abs(root.scrollTop - before) > 1) root.scrollTop = before;
      }));
    }
  }, []);
  const [headings, setHeadings] = useState<HeadingEntry[]>([]);
  const [activeHeading, setActiveHeading] = useState<string | null>(null);
  const [headingsOpen, setHeadingsOpen] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [bookmarks, setBookmarks] = useState<string[]>(() => loadBookmarks());
  const [vote, setVote] = useState<boolean | null>(() => {
    try { const r = localStorage.getItem(FEEDBACK_KEY); return r ? (JSON.parse(r) as Record<string, boolean>)[slug ?? ''] ?? null : null; } catch { return null; }
  });
  const [issueOpen, setIssueOpen] = useState(false);
  const [issueText, setIssueText] = useState('');
  const [printAll, setPrintAll] = useState(false);
  const [printPages, setPrintPages] = useState<PageView[]>([]);
  const [markingChecked, setMarkingChecked] = useState(false);
  const onHeadings = useCallback((heads: HeadingEntry[]) => {
    setHeadings(heads);
    setActiveHeading(heads[0]?.id ?? null);
  }, []);
  const openLightbox = useCallback(async (src: string, alt: string) => {
    const url = src.startsWith('/api/attachments/') ? await mintReaderUrl(src).catch(() => src) : src;
    setLightbox({ src: url, alt });
  }, []);
  const toggleBookmark = useCallback((s: string) => {
    setBookmarks((prev) => {
      const next = prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s];
      try { localStorage.setItem(BOOKMARK_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);
  const submitFeedback = useCallback(async (helpful: boolean, comment?: string) => {
    if (!slug) return;
    try {
      await api(`/manual/sections/${encodeURIComponent(slug)}/feedback`, { method: 'POST', body: { helpful, comment: comment || undefined } });
      setVote(helpful);
      try {
        const raw = localStorage.getItem(FEEDBACK_KEY);
        const map = raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
        map[slug] = helpful;
        localStorage.setItem(FEEDBACK_KEY, JSON.stringify(map));
      } catch { /* ignore */ }
      toast('ကျေးဇူးတင်ပါသည်');
    } catch (e) {
      toast((e as Error).message || 'မပို့နိုင်ပါ', 'error');
    }
  }, [slug]);
  const markChecked = useCallback(async () => {
    if (!slug) return;
    setMarkingChecked(true);
    try {
      const res = await api<{ lastCheckedAt: string }>(`/manual/manage/sections/${encodeURIComponent(slug)}/mark-checked`, { method: 'POST' });
      setPage((pg) => (pg ? { ...pg, section: { ...pg.section, lastCheckedAt: res.lastCheckedAt } } : pg));
      toast('Reviewed အဖြစ် မှတ်ပြီးပါပြီ');
    } catch (e) {
      toast((e as Error).message || 'မမှတ်နိုင်ပါ', 'error');
    } finally { setMarkingChecked(false); }
  }, [slug]);
  const startPrintAll = useCallback(async () => {
    setPrintAll(true);
    setPrintPages([]);
    for (const item of toc.flatMap((c) => [c, ...c.children])) {
      try {
        const pg = await api<PageView>(`/manual/sections/${encodeURIComponent(item.slug)}`);
        setPrintPages((prev) => [...prev, pg]);
      } catch { /* draft pages for non-managers are skipped */ }
    }
    setTimeout(() => window.print(), 600);
  }, [toc]);
  const [editOpen, setEditOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0); // bump after a save to refetch
  const searchRef = useRef<HTMLInputElement | null>(null);
  const searchLatest = useLatestRequest();

  const loadToc = useCallback(
    () =>
      api<{ sections: TocItem[] }>('/manual')
        .then((res) => {
          setToc(res.sections);
          setTocError('');
          if (!slug && res.sections[0]) navigate(`/manual/${res.sections[0].slug}`, { replace: true });
          return res.sections;
        })
        .catch((e) => setTocError((e as Error).message || 'Could not load the manual')),
    [navigate, slug],
  );

  useEffect(() => {
    void loadToc();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // one page; a 404 falls back to the manage view so an editor sees drafts
  useEffect(() => {
    if (!slug) {
      setPage(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setPageError('');
    setIsDraft(false);
    api<PageView>(`/manual/sections/${encodeURIComponent(slug)}`)
      .catch(async (e) => {
        if (!canManage) throw e;
        const draft = await api<any>(`/manual/manage/sections/${encodeURIComponent(slug)}`);
        setIsDraft(true);
        return {
          section: draft,
          chapter: null,
          prev: null,
          next: null,
        } as PageView;
      })
      .then((res) => {
        if (!alive) return;
        setPage(res);
        contentRef.current?.scrollIntoView({ block: 'start' });
      })
      .catch((e) => alive && setPageError((e as Error).message || 'Could not load this page'))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
      }, [slug, canManage, reloadKey]);

  // Heading deep-link (#6): ?h=<id> scrolls to the heading once rendered.
  useEffect(() => {
    const h = new URLSearchParams(location.hash.split('?')[1] ?? '').get('h');
    if (!h || !page) return;
    const el = document.getElementById(h);
    if (el) el.scrollIntoView({ block: 'start' });
  }, [page, headings]);

  // Active heading highlight (#1): IntersectionObserver over the body headings.
  useEffect(() => {
    if (headings.length === 0) return;
    const els = headings.map((h) => document.getElementById(h.id)).filter((el): el is HTMLElement => !!el);
    if (els.length === 0) return;
    const obs = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          if (en.isIntersecting) setActiveHeading(en.target.id);
        }
      },
      { rootMargin: '-80px 0px -70% 0px' },
    );
    els.forEach((el) => obs.observe(el));
    return () => obs.disconnect();
  }, [headings]);

  // Lightbox Esc close (#4).
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setLightbox(null); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [lightbox]);

  // debounced search (2+ characters)
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setHits(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const t = setTimeout(() => {
      const still = searchLatest.begin();
      api<SearchHit[]>(`/manual/search?q=${encodeURIComponent(term)}`)
        .then((rows) => { if (still()) setHits(rows); })
        .catch(() => { if (still()) setHits([]); })
        .finally(() => { if (still()) setSearching(false); });
    }, 300);
    return () => clearTimeout(t);
  }, [q, searchLatest]);

  const open = useCallback(
    (next: string) => {
      setTocOpen(false);
      setQ('');
      setHits(null);
      navigate(`/manual/${next}`);
    },
    [navigate],
  );

  const flat = useMemo(() => toc.flatMap((c) => [c, ...c.children]), [toc]);
  const active = flat.find((s) => s.slug === slug) ?? null;
  const activeChapter = active?.parentId ? toc.find((c) => c.id === active.parentId) ?? null : active;
  // Keyboard shortcuts: [ toggles the TOC, / focuses search, ←/→ change page.
  // Range/number inputs, edit dialogs and content-editable fields keep their
  // own keys; the manual body itself is not editable, so arrows are safe there.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
      const editing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!target?.isContentEditable;
      if (e.key === '/') {
        if (editing) return;
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (editing) return;
      if (lightbox || editOpen) return;
      if (e.key === '[') {
        e.preventDefault();
        toggleTocCollapsed();
      } else if (e.key === 'ArrowLeft' && page?.prev) {
        e.preventDefault();
        open(page.prev.slug);
      } else if (e.key === 'ArrowRight' && page?.next) {
        e.preventDefault();
        open(page.next.slug);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [page, lightbox, editOpen, toggleTocCollapsed, open]);

  const pageIndex = slug ? flat.findIndex((s) => s.slug === slug) : -1;

  return (
    <div>
      <div className="print:hidden">
        <PageHeader
          title="User Manual"
          subtitle={`AMS အသုံးပြုနည်း လမ်းညွှန် · ${flat.length} မျက်နှာ`}
          actions={
            <>
              <Button variant="ghost" onClick={() => void startPrintAll()}>
                🖨 Print / PDF
              </Button>
              {canManage && (
                <Link to="/manual/manage" className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50">
                  📑 Pages
                </Link>
              )}
              {canManage && page && (
                <Button onClick={() => setEditOpen(true)}>✏️ Edit</Button>
              )}
            </>
          }
        />
        <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 print:hidden">
          {pageIndex >= 0 && flat.length > 0 ? (
            <span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-600" aria-label={`Page ${pageIndex + 1} of ${flat.length}`}>
              📄 {pageIndex + 1} / {flat.length}
            </span>
          ) : null}
          <span className="hidden text-[11px] text-gray-400 sm:inline" title="Keyboard shortcuts">
            Shortcuts: <kbd className="rounded border border-gray-200 bg-white px-1 font-sans">/</kbd> search · <kbd className="rounded border border-gray-200 bg-white px-1 font-sans">[</kbd> TOC · <kbd className="rounded border border-gray-200 bg-white px-1 font-sans">←</kbd><kbd className="rounded border border-gray-200 bg-white px-1 font-sans">→</kbd> page
          </span>
        </div>
        <div className="mb-4">
          <input
            ref={searchRef}
            type="search"
            placeholder="Manual ထဲ ရှာရန် — ဥပမာ: /car, login, telegram"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search the manual"
            className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
          />
        </div>
      </div>

      <div className={`grid gap-4 ${tocCollapsed ? '' : 'lg:grid-cols-[260px_minmax(0,1fr)]'}`}>
        <aside className={`print:hidden ${tocCollapsed ? 'lg:hidden' : ''}`}>
          <button
            type="button"
            onClick={toggleTocCollapsed}
            aria-expanded={!tocCollapsed}
            aria-label="စားပွဲတင် ကွန်ပျူတာတွင် အခန်းစာရင်းကို ပိတ်ရန်"
            title="TOC ပိတ်"
            className="mb-2 hidden w-full items-center justify-between rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-500 hover:bg-gray-50 lg:flex"
          >
            <span>◀ TOC ပိတ်</span>
            <span className="text-gray-400">{flat.length} items</span>
          </button>
          <button
            type="button"
            onClick={() => setTocOpen((v) => !v)}
            aria-expanded={tocOpen}
            className="mb-2 flex w-full items-center justify-between rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-700 lg:hidden"
          >
            <span>📑 {activeChapter ? titleOf(activeChapter) : 'အခန်းများ'}</span>
            <span className="text-gray-400">{tocOpen ? '▲' : '▼'}</span>
          </button>

          <div className={`${tocOpen ? 'block' : 'hidden'} lg:block`}>
            <Card className="p-2 lg:sticky lg:top-4">
              {tocError ? (
                <div className="px-3 py-6 text-center text-sm text-red-600">{tocError}</div>
              ) : toc.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-gray-400">
                  {loading ? 'Loading…' : 'Manual မရှိသေးပါ'}
                </div>
              ) : (
                <>
                {bookmarks.length > 0 && (
                  <div className="mb-2 border-b border-gray-100 pb-2">
                    <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400">★ Bookmarks</div>
                    <ul>
                      {toc.flatMap((c) => [c, ...c.children]).filter((s) => bookmarks.includes(s.slug)).map((s) => (
                        <li key={s.id}>
                          <button type="button" onClick={() => open(s.slug)} className="block w-full rounded-md px-2.5 py-1.5 text-left text-[13px] text-gray-600 hover:bg-gray-50">{titleOf(s)}</button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <nav aria-label="Manual contents" className="max-h-[70vh] overflow-y-auto">
                  {toc.map((chapter) => {
                    const showPages = chapter.slug === activeChapter?.slug;
                    return (
                      <div key={chapter.id} className="mb-1">
                        <Link
                          to={`/manual/${chapter.slug}`}
                          onClick={(e) => {
                            e.preventDefault();
                            open(chapter.slug);
                          }}
                          className={`block rounded-lg px-3 py-2 text-sm font-semibold ${
                            chapter.slug === slug ? 'bg-blue-50 text-blue-700' : 'text-gray-800 hover:bg-gray-50'
                          }`}
                        >
                          {titleOf(chapter)}
                        </Link>
                        {showPages && chapter.children.length > 0 && (
                          <ul className="mt-0.5 ml-2 border-l border-gray-200 pl-2">
                            {chapter.children.map((child) => (
                              <li key={child.id}>
                                <Link
                                  to={`/manual/${child.slug}`}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    open(child.slug);
                                  }}
                                  className={`block rounded-md px-2.5 py-1.5 text-[13px] ${
                                    child.slug === slug
                                      ? 'bg-blue-50 font-medium text-blue-700'
                                      : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900'
                                  }`}
                                >
                                  {titleOf(child)}
                                </Link>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    );
                  })}
                </nav>
                </>
              )}
            </Card>
          </div>
        </aside>

        {tocCollapsed && (
          <div className="print:hidden">
            {/* Collapsed TOC: a gold strip so it reads as a control, not
                decoration. Visible only on lg+, phone uses the drawer. */}
            <button
              type="button"
              onClick={toggleTocCollapsed}
              aria-expanded={false}
              aria-label="အခန်းစာရင်းကို ဖွင့်ရန်"
              title="အခန်းစာရင်း ဖွင့်ရန် ( [ ခလုတ် )"
              className="sticky top-4 hidden flex-col items-center justify-center gap-1 w-10 py-3 rounded-lg border border-amber-400 bg-gold text-gray-900 shadow-md transition-shadow hover:shadow-lg lg:flex"
            >
              <span className="text-sm leading-none">▶</span>
              <span className="text-[10px] font-bold tracking-widest" style={{ writingMode: 'vertical-rl' }}>TOC</span>
            </button>
          </div>
        )}

        <div ref={contentRef} className="min-w-0">
          {hits !== null ? (
            <Card className="p-4 sm:p-6">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-gray-900">ရှာဖွေမှု ရလဒ် — “{q.trim()}”</h2>
                <button
                  type="button"
                  className="text-sm text-blue-600 hover:underline"
                  onClick={() => {
                    setQ('');
                    setHits(null);
                  }}
                >
                  ဖျက်မည်
                </button>
              </div>
              {searching ? (
                <div className="py-8 text-center text-sm text-gray-400">ရှာနေပါသည်…</div>
              ) : hits.length === 0 ? (
                <Empty label={`“${q.trim()}” အတွက် မတွေ့ပါ`} />
              ) : (
                <ul className="divide-y divide-gray-100">
                  {hits.map((h) => (
                    <li key={h.slug}>
                      <button type="button" onClick={() => open(h.slug)} className="w-full py-3 text-left hover:bg-gray-50">
                        {h.chapter && (
                          <div className="text-xs font-medium uppercase tracking-wide text-gray-400">{h.chapter}</div>
                        )}
                        <div className="mt-0.5 text-sm font-semibold text-blue-700">
                          <Highlight text={titleOf(h)} term={q} />
                          {isStale(h.lastCheckedAt) && <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">မစစ်ဆေးရသေးပါ</span>}
                        </div>
                        <p className="mt-1 text-sm leading-relaxed text-gray-600">
                          <Highlight text={h.snippet} term={q} />
                        </p>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          ) : pageError ? (
            <Card className="p-6">
              <div className="text-sm text-red-600">{pageError}</div>
              {toc[0] && (
                <button
                  type="button"
                  className="mt-3 text-sm text-blue-600 hover:underline"
                  onClick={() => open(toc[0].slug)}
                >
                  ← Manual ပထမမျက်နှာသို့
                </button>
              )}
            </Card>
          ) : !page ? (
            <Card className="p-8 text-center text-sm text-gray-400">{loading ? 'Loading…' : 'No page selected'}</Card>
          ) : (
            <>
              <Card className="p-4 sm:p-7">
                <div className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-gray-400 print:hidden">
                  {page.chapter && <span>{titleOf(page.chapter)}</span>}
                  {isDraft && <Badge color="gray">Draft preview</Badge>}
                </div>
                <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 print:hidden">
                  <button
                    type="button"
                    onClick={() => toggleBookmark(page.section.slug)}
                    aria-pressed={bookmarks.includes(page.section.slug)}
                    className="rounded-full border border-gray-200 px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-50"
                  >
                    {bookmarks.includes(page.section.slug) ? '★ Bookmarked' : '☆ Bookmark'}
                  </button>
                  {page.section.lastCheckedAt ? (
                    <span className={`whitespace-nowrap ${isStale(page.section.lastCheckedAt) ? 'text-xs font-medium text-amber-600' : 'text-xs text-gray-400'}`}>
                      နောက်ဆုံး စစ်ဆေးချိန် — {fmtDateTime(page.section.lastCheckedAt)}{isStale(page.section.lastCheckedAt) ? ' (၆ လ ကျော်ပြီ)' : ''}
                    </span>
                  ) : (
                    <span className="whitespace-nowrap text-xs font-medium text-amber-600">မစစ်ဆေးရသေးပါ</span>
                  )}
                  {canManage && (
                    <button
                      type="button"
                      onClick={() => void markChecked()}
                      disabled={markingChecked}
                      className="whitespace-nowrap rounded-full border border-gray-200 px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-50"
                    >
                      {/* phone: short label so the pill never wraps */}
                      <span className="sm:hidden">{markingChecked ? '…' : 'Reviewed'}</span>
                      <span className="hidden sm:inline">{markingChecked ? 'Marking…' : 'Mark reviewed'}</span>
                    </button>
                  )}
                </div>
                <h2 className="text-xl font-bold tracking-tight text-gray-900">
                  {page.section.titleMm || page.section.titleEn}
                </h2>
                {page.section.titleMm && page.section.titleMm !== page.section.titleEn && (
                  <div className="mt-0.5 text-sm text-gray-500">{page.section.titleEn}</div>
                )}
                {headings.length > 1 && (
                  <>
                    <button
                      type="button"
                      onClick={() => setHeadingsOpen((v) => !v)}
                      aria-expanded={headingsOpen}
                      className="mb-2 flex w-full items-center justify-between rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-700 lg:hidden print:hidden"
                    >
                      <span>On this page</span>
                      <span className="text-gray-400">{headingsOpen ? '▲' : '▼'}</span>
                    </button>
                    <nav aria-label="On this page" className={`${headingsOpen ? 'block' : 'hidden'} mb-4 rounded-lg border border-gray-100 bg-gray-50/60 p-2 lg:block print:hidden`}>
                      <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400">On this page</div>
                      <ul>
                        {headings.map((h) => (
                          <li key={h.id}>
                            <a
                              href={`#/manual/${page.section.slug}?h=${h.id}`}
                              onClick={(e) => { e.preventDefault(); document.getElementById(h.id)?.scrollIntoView({ block: 'start' }); setActiveHeading(h.id); setHeadingsOpen(false); }}
                              className={`block rounded px-2 py-1 text-[13px] ${h.level === 3 ? 'pl-5' : ''} ${activeHeading === h.id ? 'bg-blue-50 font-medium text-blue-700' : 'text-gray-600 hover:bg-gray-50'}`}
                            >
                              {h.text}
                            </a>
                          </li>
                        ))}
                      </ul>
                    </nav>
                  </>
                )}
                <ManualBody html={page.section.bodyHtml} highlightTerm={q.trim().length >= 2 ? q : undefined} onHeadings={onHeadings} onImageClick={(src, alt) => void openLightbox(src, alt)} />
                <footer className="mt-8 clear-both border-t border-gray-200 pt-3 text-xs text-gray-400">
                  <span>နောက်ဆုံး ပြင်ဆင်ချိန် — {fmtDateTime(page.section.updatedAt)}</span>
                  {page.section.updatedByName ? <span> · {page.section.updatedByName}</span> : null}
                  {page.section.lastCheckedAt ? <span> · စစ်ဆေးပြီး — {fmtDateTime(page.section.lastCheckedAt)}</span> : null}
                </footer>
                <div className="mt-4 rounded-lg border border-gray-100 px-3 py-3 print:hidden">
                  <div className="text-sm text-gray-700">ဤစာမျက်နှာက အသုံးဝင်ပါသလား?</div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {vote === null ? (
                      <>
                        <button type="button" onClick={() => void submitFeedback(true)} className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm hover:bg-gray-50">👍 Yes</button>
                        <button type="button" onClick={() => void submitFeedback(false)} className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm hover:bg-gray-50">👎 No</button>
                      </>
                    ) : (
                      <span className="text-xs text-gray-500">{vote ? '👍 အသုံးဝင်သည်' : '👎 အသုံးမဝင်ပါ'} — ကျေးဇူးတင်ပါသည်</span>
                    )}
                    <button type="button" onClick={() => setIssueOpen((v) => !v)} className="text-xs text-blue-600 hover:underline">ပြဿနာ တင်ပြရန်</button>
                  </div>
                  {issueOpen && (
                    <div className="mt-2">
                      <textarea
                        value={issueText}
                        onChange={(e) => setIssueText(e.target.value)}
                        rows={3}
                        maxLength={1000}
                        placeholder="ဘာမှားနေသလဲ / ဘာလိုအပ်သလဲ…"
                        className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                      />
                      <div className="mt-1 flex justify-end gap-2">
                        <button type="button" onClick={() => setIssueOpen(false)} className="rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-50">Cancel</button>
                        <button
                          type="button"
                          disabled={!issueText.trim()}
                          onClick={() => { void submitFeedback(false, issueText.trim()); setIssueText(''); setIssueOpen(false); }}
                          className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white disabled:opacity-50"
                        >Submit</button>
                      </div>
                    </div>
                  )}
                </div>
              </Card>

              <div className="mt-3 flex items-center justify-between gap-2 print:hidden">
                {page.prev ? (
                  <button
                    type="button"
                    onClick={() => open(page.prev!.slug)}
                    className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    ← {titleOf(page.prev)}
                  </button>
                ) : (
                  <span />
                )}
                {pageIndex >= 0 && flat.length > 0 ? (
                  <span className="text-xs text-gray-400" aria-label={`Page ${pageIndex + 1} of ${flat.length}`}>
                    {pageIndex + 1} / {flat.length}
                  </span>
                ) : (
                  <span />
                )}
                {page.next ? (
                  <button
                    type="button"
                    onClick={() => open(page.next!.slug)}
                    className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-right text-sm text-gray-700 hover:bg-gray-50"
                  >
                    {titleOf(page.next)} →
                  </button>
                ) : (
                  <span />
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {lightbox && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.alt || 'Screenshot'}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 print:hidden"
          onClick={() => setLightbox(null)}
        >
          <img src={lightbox.src} alt={lightbox.alt} className="max-h-[90vh] max-w-full rounded-lg object-contain" />
          <button type="button" aria-label="Close" onClick={() => setLightbox(null)} className="absolute right-4 top-4 rounded-full bg-white/90 px-3 py-1 text-sm font-medium text-gray-800">× Close (Esc)</button>
        </div>
      )}

      {printAll && (
        <div className="hidden print:block">
          <div className="manual-print-cover">
            <div className="manual-print-cover-title">User Manual</div>
            <div className="manual-print-cover-sub">AMS အသုံးပြုနည်း လမ်းညွှန် · {printPages.length} မျက်နှာ</div>
          </div>
          {printPages.map((pg) => (
            <div key={pg.section.slug} className="manual-print-page">
              <h1>{titleOf(pg.section)}</h1>
              <ManualBody html={pg.section.bodyHtml} />
            </div>
          ))}
        </div>
      )}

      {editOpen && page && (
        <ManualEditor
          slug={page.section.slug}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            void loadToc();
            setEditOpen(false);
            setReloadKey((k) => k + 1); // refetch the page the editor just changed
          }}
        />
      )}
    </div>
  );
}
