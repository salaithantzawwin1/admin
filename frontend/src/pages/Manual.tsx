import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, hasPermission } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader } from '../components/ui';
import { ManualEditor } from '../components/ManualEditor';
import { fmtDateTime } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';
import { mintReaderUrl } from '../components/TicketedBody';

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
}

const titleOf = (t: { titleEn: string; titleMm: string | null }) => t.titleMm || t.titleEn;

/**
 * Page body. An <img> cannot send the session header, so every screenshot is
 * pointed at a short-lived media ticket (the same mechanism the announcement
 * attachments use) instead of the bare download URL.
 */
function ManualBody({ html }: { html: string }) {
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
    let alive = true;
    const shots = [...root.querySelectorAll('img')].filter((img) =>
      (img.getAttribute('src') ?? '').startsWith('/api/attachments/') || (img.dataset.srcPath ?? '').startsWith('/api/attachments/'),
    );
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
  }, [html]);
  return (
    <div
      ref={(el) => {
        ref.current = el;
        // blank attachment srcs on first paint, before the browser can fetch
        // the bare URL (which would 401); tickets restore them right after
        if (!el) return;
        for (const img of el.querySelectorAll('img')) {
          const src = img.getAttribute('src') ?? '';
          if (src.startsWith('/api/attachments/')) {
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

  const [tocOpen, setTocOpen] = useState(false); // mobile drawer
  const [editOpen, setEditOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0); // bump after a save to refetch
  const contentRef = useRef<HTMLDivElement | null>(null);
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

  return (
    <div>
      <div className="print:hidden">
        <PageHeader
          title="User Manual"
          subtitle={`AMS အသုံးပြုနည်း လမ်းညွှန် · ${flat.length} မျက်နှာ`}
          actions={
            <>
              <Button variant="ghost" onClick={() => window.print()}>
                🖨 Print / PDF
              </Button>
              {canManage && (
                <Link to="/manual/manage">
                  <Button variant="ghost">📑 Pages</Button>
                </Link>
              )}
              {canManage && page && (
                <Button onClick={() => setEditOpen(true)}>✏️ Edit</Button>
              )}
            </>
          }
        />
        <div className="mb-4">
          <Input
            type="search"
            placeholder="Manual ထဲ ရှာရန် — ဥပမာ: /car, login, telegram"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search the manual"
          />
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <aside className="print:hidden">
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
              )}
            </Card>
          </div>
        </aside>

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
                <h2 className="text-xl font-bold tracking-tight text-gray-900">
                  {page.section.titleMm || page.section.titleEn}
                </h2>
                {page.section.titleMm && page.section.titleMm !== page.section.titleEn && (
                  <div className="mt-0.5 text-sm text-gray-500">{page.section.titleEn}</div>
                )}
                <ManualBody html={page.section.bodyHtml} />
                <footer className="mt-8 clear-both border-t border-gray-200 pt-3 text-xs text-gray-400">
                  <span>နောက်ဆုံး ပြင်ဆင်ချိန် — {fmtDateTime(page.section.updatedAt)}</span>
                  {page.section.updatedByName ? <span> · {page.section.updatedByName}</span> : null}
                </footer>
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
