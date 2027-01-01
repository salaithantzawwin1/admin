import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { api, hasPermission } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader } from '../components/ui';
import { ManualEditor } from '../components/ManualEditor';
import { ManualBody, type HeadingEntry } from '../components/ManualBody';
import { fmtDateTime } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';
import { mintReaderUrl } from '../components/TicketedBody';
import { toast } from '../components/Toast';
import { ZoomableImage } from '../components/ZoomableImage';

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
    lastCheckedByName?: string | null;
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

/** Depth-first order: chapter, its pages, and each page's sub-pages. */
const flattenToc = (items: TocItem[]): TocItem[] =>
  items.flatMap((item) => [item, ...flattenToc(item.children ?? [])]);

/** The chapter → page → sub-page chain that leads to `slug`. */
const tocPath = (items: TocItem[], slug: string): TocItem[] => {
  for (const item of items) {
    if (item.slug === slug) return [item];
    const childPath = tocPath(item.children ?? [], slug);
    if (childPath.length > 0) return [item, ...childPath];
  }
  return [];
};

const BOOKMARK_KEY = 'ams_manual_bookmarks';
const FEEDBACK_KEY = 'ams_manual_feedback';

function loadBookmarks(): string[] {
  try {
    const raw = localStorage.getItem(BOOKMARK_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

function isStale(lastCheckedAt?: string | null): boolean {
  if (!lastCheckedAt) return true;
  const ms = Date.now() - new Date(lastCheckedAt).getTime();
  return Number.isFinite(ms) && ms > 180 * 24 * 60 * 60 * 1000;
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
  // Term to keep highlighted on the page opened from a search result.
  const [searchJump, setSearchJump] = useState<{ slug: string; term: string } | null>(null);

  const contentRef = useRef<HTMLDivElement | null>(null);
  const viewedRef = useRef<string | null>(null);
  const readerShellRef = useRef<HTMLDivElement | null>(null);
  const stickyHeadRef = useRef<HTMLDivElement | null>(null);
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
  const tocWrapRef = useRef<HTMLDivElement | null>(null);
  const [tocStuck, setTocStuck] = useState(false);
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
      const res = await api<{ lastCheckedAt: string; lastCheckedByName?: string | null }>(`/manual/manage/sections/${encodeURIComponent(slug)}/mark-checked`, { method: 'POST' });
      setPage((pg) => (pg ? { ...pg, section: { ...pg.section, lastCheckedAt: res.lastCheckedAt, lastCheckedByName: res.lastCheckedByName ?? pg.section.lastCheckedByName } } : pg));
      toast('Reviewed အဖြစ် မှတ်ပြီးပါပြီ');
    } catch (e) {
      toast((e as Error).message || 'မမှတ်နိုင်ပါ', 'error');
    } finally { setMarkingChecked(false); }
  }, [slug]);
  const startPrintAll = useCallback(async () => {
    setPrintAll(true);
    setPrintPages([]);
    for (const item of flattenToc(toc)) {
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

  // Keep the editor paper width in sync with the Live reader card width, so
  // photos (percent widths) and 100% tables have the same pixel size in the
  // editor and in the published page. Scope the variable to this reader page,
  // not <html>: navigating to Manual Pages must never leave a stale width
  // behind. The editor overlay opens inside this container.
  useEffect(() => {
    const card = document.querySelector('.manual-reader-card') as HTMLElement | null;
    const host = readerShellRef.current;
    if (!card || !host) return;
    const update = () => {
      const c = document.querySelector('.manual-reader-card') as HTMLElement | null;
      if (!c || !c.isConnected) return;
      const width = c.offsetWidth;
      // The card can briefly measure 0px during a route transition. Ignore
      // that instead of collapsing the editor paper to padding only.
      if (width >= 320) host.style.setProperty('--reader-card-width', `${width}px`);
    };
    update();
    const ro = new (window as any).ResizeObserver(update);
    ro.observe(card);
    window.addEventListener('resize', update);
    const t = window.setTimeout(update, 200);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
      window.clearTimeout(t);
      host.style.removeProperty('--reader-card-width');
    };
  }, [page]);

  // Publish the sticky header height so scroll-margin-top keeps jump targets
  // (search results, headings) clear of the app bar and the header card.
  useEffect(() => {
    const el = stickyHeadRef.current;
    const host = readerShellRef.current;
    if (!el || !host) return;
    const update = () => host.style.setProperty('--manual-sticky-h', `${el.offsetHeight}px`);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener('resize', update);
    // The Myanmar webfont can change the header height after first paint.
    void document.fonts?.ready.then(update);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
      host.style.removeProperty('--manual-sticky-h');
    };
  }, []);

  // TOC card: once it sticks below the header there is more room under it than
  // at scroll 0 (the toggle button and header are no longer above it). Track
  // the stuck state so the card can use the full viewport height while sticky.
  useEffect(() => {
    if (tocCollapsed) { setTocStuck(false); return; }
    const wrap = tocWrapRef.current;
    const card = wrap?.firstElementChild as HTMLElement | null;
    if (!card) return;
    // Sticky only exists on desktop (lg). On phones the drawer card is not
    // sticky and can be hidden (rect 0×0), which must not count as stuck.
    const mq = window.matchMedia('(min-width: 1024px)');
    const update = () => {
      if (!mq.matches) { setTocStuck(false); return; }
      const rect = card.getBoundingClientRect();
      if (rect.height === 0) { setTocStuck(false); return; }
      const stuckTop = parseFloat(getComputedStyle(card).top) || 0;
      setTocStuck(rect.top <= stuckTop + 1);
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    mq.addEventListener?.('change', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      mq.removeEventListener?.('change', update);
    };
  }, [tocCollapsed, page, slug, loading]);

  // Page view counter (#10): one row per reader page open (draft previews
  // and print-all fetches do not count).
  useEffect(() => {
    if (!slug || !page || isDraft) return;
    if (viewedRef.current === slug) return;
    viewedRef.current = slug;
    void api(`/manual/sections/${encodeURIComponent(slug)}/view`, { method: 'POST' }).catch(() => undefined);
  }, [slug, page, isDraft]);

  // Heading deep-link (#6/#9): ?h=<id> (also legacy #...?h=<id>) scrolls to
  // the heading once rendered.
  useEffect(() => {
    const h =
      new URLSearchParams(location.search).get('h') ||
      new URLSearchParams(location.hash.split('?')[1] ?? '').get('h');
    if (!h || !page) return;
    const scroll = () => {
      const el = document.getElementById(h);
      if (el) el.scrollIntoView({ block: 'start' });
    };
    scroll();
    // Images above the heading get their media tickets a moment later; when
    // they load, the heading moves down, so repeat the jump after layout.
    const timers = [150, 400, 900].map((ms) => window.setTimeout(scroll, ms));
    const imgs = [...document.querySelectorAll('.rich-content img')];
    imgs.forEach((img) => img.addEventListener('load', scroll));
    return () => {
      timers.forEach((t) => window.clearTimeout(t));
      imgs.forEach((img) => img.removeEventListener('load', scroll));
    };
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
      setSearchJump(null);
      navigate(`/manual/${next}`);
    },
    [navigate],
  );

  // Open a search result and remember the term so the target page can
  // highlight the matches and jump to the first one.
  const openSearchHit = useCallback(
    (hit: SearchHit) => {
      const term = q.trim();
      setTocOpen(false);
      setQ('');
      setHits(null);
      setSearchJump({ slug: hit.slug, term });
      navigate(`/manual/${hit.slug}`);
    },
    [navigate, q],
  );

  // Search result jump: after the page body is rendered and highlighted,
  // scroll the first match clear of the sticky header. Title-only matches
  // have no body mark, so they land on the page top instead.
  useEffect(() => {
    if (!searchJump || !page || searchJump.slug !== slug) return;
    if (searchJump.term.trim().length < 2) return;
    let cancelled = false;
    const jump = () => {
      if (cancelled) return;
      const mark = contentRef.current?.querySelector('.manual-reader-card mark.manual-search-hit') as HTMLElement | null;
      if (mark) mark.scrollIntoView({ block: 'start' });
      else contentRef.current?.scrollIntoView({ block: 'start' });
    };
    jump();
    // Re-run after fonts/layout settle so the sticky header height is final.
    const t = window.setTimeout(jump, 120);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [searchJump, page, slug, headings]);

  const flat = useMemo(() => flattenToc(toc), [toc]);
  const activePath = useMemo(() => (slug ? tocPath(toc, slug) : []), [toc, slug]);
  const activeChapter = activePath[0] ?? null;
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

  // Related pages (#11): nearby pages in the same chapter, plus parent/child
  // pages, so readers can continue without going back to the TOC. All from
  // the tree; no extra API call.
  const relatedPages = useMemo(() => {
    if (!slug || !page) return [];
    const out: TocItem[] = [];
    const add = (item?: TocItem | null) => {
      if (!item) return;
      if (item.slug === slug || item.slug === page.prev?.slug || item.slug === page.next?.slug) return;
      if (out.some((x) => x.slug === item.slug)) return;
      out.push(item);
    };
    const current = flat.find((s) => s.slug === slug);
    const parent = activePath.length > 1 ? activePath[activePath.length - 2] : null;
    if (activeChapter && activeChapter.slug !== slug) add(activeChapter);
    for (const child of current?.children ?? []) add(child);
    const siblings = parent ? (parent.children ?? []) : toc;
    for (const sib of siblings) add(sib);
    return out.slice(0, 6);
  }, [slug, page, flat, activePath, activeChapter, toc]);

  const renderTocBranch = (nodes: TocItem[], depth: number) => (
    <ul className={depth === 1 ? 'mt-0.5 ml-2 border-l border-gray-200 pl-2' : 'mt-0.5 ml-2 border-l border-gray-100 pl-2'}>
      {nodes.map((node) => (
        <li key={node.id}>
          <Link
            to={`/manual/${node.slug}`}
            onClick={(e) => {
              e.preventDefault();
              open(node.slug);
            }}
            className={`block rounded-md px-2.5 py-1.5 ${depth === 1 ? 'text-[13px]' : 'text-[12px]'} ${
              node.slug === slug
                ? 'bg-blue-50 font-medium text-blue-700'
                : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900'
            }`}
          >
            {titleOf(node)}
          </Link>
          {node.children?.length > 0 && renderTocBranch(node.children, depth + 1)}
        </li>
      ))}
    </ul>
  );

  return (
    <div ref={readerShellRef}>
      <div
        ref={stickyHeadRef}
        className="mb-4 rounded-xl border border-gray-200/80 bg-white/95 lg:sticky lg:z-20 lg:px-4 lg:py-3 lg:shadow-card print:hidden"
        style={{ top: 'calc(var(--ams-header-h, 69px) + 12px)' }}
      >
        <PageHeader
          className="mb-3"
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
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 print:hidden">
          {pageIndex >= 0 && flat.length > 0 ? (
            <span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-600" aria-label={`Page ${pageIndex + 1} of ${flat.length}`}>
              📄 {pageIndex + 1} / {flat.length}
            </span>
          ) : null}
          <span className="hidden text-[11px] text-gray-500 sm:inline" title="Keyboard shortcuts">
            Shortcuts: <kbd className="rounded border border-gray-300 bg-white px-1 font-sans">/</kbd> search · <kbd className="rounded border border-gray-300 bg-white px-1 font-sans">[</kbd> TOC · <kbd className="rounded border border-gray-300 bg-white px-1 font-sans">←</kbd><kbd className="rounded border border-gray-300 bg-white px-1 font-sans">→</kbd> page
          </span>
        </div>
        <div className="flex items-center gap-2">
          {tocCollapsed && (
            <button
              type="button"
              onClick={toggleTocCollapsed}
              aria-expanded={false}
              aria-label="အခန်းစာရင်းကို ဖွင့်ရန်"
              title="အခန်းစာရင်း ဖွင့်ရန် ( [ ခလုတ် )"
              className="hidden h-[38px] shrink-0 items-center gap-1.5 rounded-lg border border-amber-400 bg-gold px-3 text-xs font-bold text-gray-900 shadow-sm transition hover:bg-gold-light hover:shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 lg:flex"
            >
              <span className="text-sm leading-none">▶</span>
              <span>TOC</span>
            </button>
          )}
          <input
            ref={searchRef}
            type="search"
            placeholder="Manual ထဲ ရှာရန် — ဥပမာ: /car, login, telegram"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search the manual"
            className="min-w-0 flex-1 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
          />
        </div>
      </div>

      <div className={`grid gap-4 ${tocCollapsed ? '' : 'lg:grid-cols-[260px_minmax(0,1fr)]'}`}>
        <aside className={`manual-toc-aside print:hidden lg:flex lg:flex-col ${tocCollapsed ? 'lg:hidden' : ''}`}>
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

          <div ref={tocWrapRef} className={`${tocOpen ? 'block' : 'hidden'} lg:block lg:min-h-0 lg:flex-1`}>
            <Card
              className="p-2 lg:sticky lg:overflow-y-auto"
              style={{
                top: 'calc(var(--ams-header-h, 69px) + 12px + var(--manual-sticky-h, 158px) + 12px)',
                // Scroll 0: fit inside the viewport before the card sticks.
                // Main top padding 24 + header margin 16 + TOC toggle button and
                // margin 38 + 12px bottom gap, on top of app bar and header.
                // Sticky: the toggle button and header scroll away, so only the
                // app bar, header card, card top and 12px bottom gap count.
                maxHeight: tocStuck
                  ? 'calc(100vh - var(--ams-header-h, 69px) - 12px - var(--manual-sticky-h, 158px) - 12px - 12px)'
                  : 'calc(100vh - var(--ams-header-h, 69px) - var(--manual-sticky-h, 158px) - 24px - 16px - 38px - 12px)',
              }}
            >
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
                      {flattenToc(toc).filter((s) => bookmarks.includes(s.slug)).map((s) => (
                        <li key={s.id}>
                          <button type="button" onClick={() => open(s.slug)} className="block w-full rounded-md px-2.5 py-1.5 text-left text-[13px] text-gray-600 hover:bg-gray-50">{titleOf(s)}</button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <nav aria-label="Manual contents" className="max-h-[70vh] overflow-y-auto lg:max-h-none lg:overflow-visible">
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
                        {showPages && chapter.children.length > 0 && renderTocBranch(chapter.children, 1)}
                      </div>
                    );
                  })}
                </nav>
                </>
              )}
            </Card>
          </div>
        </aside>

        

        <div ref={contentRef} className="min-w-0 manual-reader-content">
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
                      <button type="button" onClick={() => openSearchHit(h)} className="w-full py-3 text-left hover:bg-gray-50">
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
              <Card className="manual-reader-card p-4 sm:p-7">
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
                  {searchJump && searchJump.slug === slug
                    ? <Highlight text={page.section.titleMm || page.section.titleEn} term={searchJump.term} />
                    : (page.section.titleMm || page.section.titleEn)}
                </h2>
                {page.section.titleMm && page.section.titleMm !== page.section.titleEn && (
                  <div className="mt-0.5 text-sm text-gray-500">
                    {searchJump && searchJump.slug === slug
                      ? <Highlight text={page.section.titleEn} term={searchJump.term} />
                      : page.section.titleEn}
                  </div>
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
                <ManualBody html={page.section.bodyHtml} highlightTerm={searchJump && searchJump.slug === slug ? searchJump.term : undefined} onHeadings={onHeadings} onImageClick={(src, alt) => void openLightbox(src, alt)} copyHeadingSlug={isDraft ? undefined : page.section.slug} />
                <footer className="mt-8 clear-both border-t border-gray-200 pt-3 text-xs text-gray-400">
                  <span>နောက်ဆုံး ပြင်ဆင်ချိန် — {fmtDateTime(page.section.updatedAt)}</span>
                  {page.section.updatedByName ? <span> · {page.section.updatedByName}</span> : null}
                  {page.section.lastCheckedAt ? <span> · စစ်ဆေးပြီး — {fmtDateTime(page.section.lastCheckedAt)}{page.section.lastCheckedByName ? ` · ${page.section.lastCheckedByName}` : ''}</span> : null}
                </footer>
                <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-gray-100 px-3 py-2 print:hidden">
                  <span className="text-xs text-gray-600">ဤစာမျက်နှာက အသုံးဝင်ပါသလား?</span>
                  <div className="flex items-center gap-1.5">
                    {vote === null ? (
                      <>
                        <button type="button" onClick={() => void submitFeedback(true)} className="min-h-7 rounded-md border border-gray-200 px-2.5 py-1 text-xs hover:bg-gray-50">👍 Yes</button>
                        <button type="button" onClick={() => void submitFeedback(false)} className="min-h-7 rounded-md border border-gray-200 px-2.5 py-1 text-xs hover:bg-gray-50">👎 No</button>
                      </>
                    ) : (
                      <span className="text-xs text-gray-500">{vote ? '👍 အသုံးဝင်သည်' : '👎 အသုံးမဝင်ပါ'} — ကျေးဇူးတင်ပါသည်</span>
                    )}
                    <button type="button" onClick={() => setIssueOpen((v) => !v)} className="text-xs text-blue-600 hover:underline">ပြဿနာ တင်ပြရန်</button>
                  </div>
                  {issueOpen && (
                    <div className="w-full">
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

              {relatedPages.length > 0 && (
                <div className="mt-3 rounded-xl border border-gray-200 bg-white p-3 print:hidden">
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-gray-400">ဆက်စပ်စာမျက်နှာများ</div>
                  <div className="flex flex-wrap gap-2">
                    {relatedPages.map((rp) => (
                      <button
                        key={rp.id}
                        type="button"
                        onClick={() => open(rp.slug)}
                        className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-1.5 text-left text-xs text-gray-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                      >
                        {titleOf(rp)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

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
          <ZoomableImage
            src={lightbox.src}
            alt={lightbox.alt || 'Screenshot'}
            resetKey={lightbox.src}
            className="h-[85vh] w-full max-w-6xl overflow-hidden rounded-xl bg-slate-950"
            imgClassName="rounded-lg"
          />
          <button type="button" aria-label="Close" onClick={() => setLightbox(null)} className="absolute right-4 top-4 z-20 rounded-full bg-white/90 px-3 py-1 text-sm font-medium text-gray-800">× Close (Esc)</button>
        </div>
      )}

      {printAll && createPortal(
        <div className="manual-print-book hidden print:block">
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
        </div>,
        document.body,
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
