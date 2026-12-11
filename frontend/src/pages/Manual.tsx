import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, hasPermission } from '../api';
import { Button, Card, Empty, Input, PageHeader } from '../components/ui';
import { fmtDateTime } from '../util/yangonTime';

/**
 * User Manual — Phase 1 (read).
 *
 * Every signed-in user can open this page: the API gate is the session alone,
 * with no permission check. The left column is the chapter tree, the right one
 * is the page body. Search filters over titles and text on the server, so a
 * word inside a long page still finds its page.
 *
 * The `Edit` button appears only for `manual.manage` holders and opens the
 * editor in Phase 2 — until then it links nowhere and says so.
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

interface SectionView {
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

/** Mark every occurrence of the search term inside a plain-text snippet. */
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

const titleOf = (t: { titleEn: string; titleMm: string | null }) => t.titleMm || t.titleEn;

export default function Manual() {
  const { slug } = useParams<{ slug?: string }>();
  const navigate = useNavigate();

  const [toc, setToc] = useState<TocItem[]>([]);
  const [tocLoading, setTocLoading] = useState(true);
  const [tocError, setTocError] = useState('');

  const [page, setPage] = useState<SectionView | null>(null);
  const [pageError, setPageError] = useState('');
  const [pageLoading, setPageLoading] = useState(false);

  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [tocOpen, setTocOpen] = useState(false); // mobile drawer
  const contentRef = useRef<HTMLDivElement | null>(null);
  const canManage = hasPermission('manual.manage');

  // ---- table of contents (once)
  useEffect(() => {
    let alive = true;
    api<{ sections: TocItem[] }>('/manual')
      .then((res) => {
        if (!alive) return;
        setToc(res.sections);
        // no page picked yet → open the first chapter so the screen is never blank
        const first = res.sections[0];
        if (!slug && first) navigate(`/manual/${first.slug}`, { replace: true });
      })
      .catch((e) => alive && setTocError((e as Error).message || 'Could not load the manual'))
      .finally(() => alive && setTocLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- one page
  useEffect(() => {
    if (!slug) {
      setPage(null);
      return;
    }
    let alive = true;
    setPageLoading(true);
    setPageError('');
    api<SectionView>(`/manual/sections/${encodeURIComponent(slug)}`)
      .then((res) => {
        if (!alive) return;
        setPage(res);
        // new page → start at the top, not where the previous one was scrolled
        contentRef.current?.scrollIntoView({ block: 'start' });
      })
      .catch((e) => alive && setPageError((e as Error).message || 'Could not load this page'))
      .finally(() => alive && setPageLoading(false));
    return () => {
      alive = false;
    };
  }, [slug]);

  // ---- search, debounced (a 1-letter query returns nothing by design)
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setHits(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const t = setTimeout(() => {
      api<SearchHit[]>(`/manual/search?q=${encodeURIComponent(term)}`)
        .then((res) => setHits(res))
        .catch(() => setHits([]))
        .finally(() => setSearching(false));
    }, 300);
    return () => clearTimeout(t);
  }, [q]);

  const open = useCallback(
    (next: string) => {
      setTocOpen(false);
      setQ('');
      setHits(null);
      navigate(`/manual/${next}`);
    },
    [navigate],
  );

  const flat = useMemo(() => {
    const out: TocItem[] = [];
    for (const chapter of toc) {
      out.push(chapter);
      out.push(...chapter.children);
    }
    return out;
  }, [toc]);

  const active = flat.find((s) => s.slug === slug) ?? null;
  const activeChapter = active
    ? active.parentId
      ? toc.find((c) => c.id === active.parentId) ?? null
      : active
    : null;

  const totalPages = flat.length;

  return (
    <div>
      <div className="print:hidden">
        <PageHeader
          title="User Manual"
          subtitle={`AMS အသုံးပြုနည်း လမ်းညွှန် · ${totalPages} မျက်နှာ`}
          actions={
            <>
              <Button variant="ghost" onClick={() => window.print()}>
                🖨 Print / PDF
              </Button>
              {canManage && (
                <Button variant="ghost" title="Phase 2 — the editor comes next" disabled>
                  ✏️ Edit
                </Button>
              )}
            </>
          }
        />

        {/* search */}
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
        {/* ---- table of contents ---- */}
        <aside className="print:hidden">
          <button
            type="button"
            onClick={() => setTocOpen((v) => !v)}
            className="mb-2 flex w-full items-center justify-between rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-700 lg:hidden"
            aria-expanded={tocOpen}
          >
            <span>📑 {activeChapter ? titleOf(activeChapter) : 'အခန်းများ'}</span>
            <span className="text-gray-400">{tocOpen ? '▲' : '▼'}</span>
          </button>

          <div className={`${tocOpen ? 'block' : 'hidden'} lg:block`}>
            <Card className="p-2 lg:sticky lg:top-4">
              {tocLoading ? (
                <div className="px-2 py-6 text-center text-sm text-gray-400">Loading…</div>
              ) : toc.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-gray-400">
                  Manual မရှိသေးပါ
                </div>
              ) : (
                <nav aria-label="Manual contents" className="max-h-[70vh] overflow-y-auto">
                  {toc.map((chapter) => {
                    const isOpen = chapter.slug === activeChapter?.slug || chapter.children.some((c) => c.slug === slug);
                    return (
                      <div key={chapter.id} className="mb-1">
                        <Link
                          to={`/manual/${chapter.slug}`}
                          onClick={(e) => {
                            e.preventDefault();
                            open(chapter.slug);
                          }}
                          className={`block rounded-lg px-3 py-2 text-sm font-semibold ${
                            chapter.slug === slug
                              ? 'bg-blue-50 text-blue-700'
                              : 'text-gray-800 hover:bg-gray-50'
                          }`}
                        >
                          {titleOf(chapter)}
                        </Link>
                        {isOpen && chapter.children.length > 0 && (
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

        {/* ---- body ---- */}
        <div ref={contentRef} className="min-w-0">
          {/* search results take over the body until the query is cleared */}
          {hits !== null ? (
            <Card className="p-4 sm:p-6">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-gray-900">
                  ရှာဖွေမှု ရလဒ် — “{q.trim()}”
                </h2>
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
                      <button
                        type="button"
                        onClick={() => open(h.slug)}
                        className="w-full py-3 text-left hover:bg-gray-50"
                      >
                        {h.chapter && (
                          <div className="text-xs font-medium uppercase tracking-wide text-gray-400">
                            {h.chapter}
                          </div>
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
              <button
                type="button"
                className="mt-3 text-sm text-blue-600 hover:underline"
                onClick={() => open(toc[0]?.slug ?? 'introduction')}
              >
                ← Manual ပထမမျက်နှာသို့
              </button>
            </Card>
          ) : !page || pageLoading ? (
            <Card className="p-8 text-center text-sm text-gray-400">Loading…</Card>
          ) : (
            <>
              <Card className="p-4 sm:p-7">
                {page.chapter && (
                  <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-400 print:hidden">
                    {titleOf(page.chapter)}
                  </div>
                )}
                <h2 className="text-xl font-bold tracking-tight text-gray-900">
                  {page.section.titleMm || page.section.titleEn}
                </h2>
                {page.section.titleMm && page.section.titleMm !== page.section.titleEn && (
                  <div className="mt-0.5 text-sm text-gray-500">{page.section.titleEn}</div>
                )}
                <div
                  className="rich-content mt-4 text-[15px] leading-7 text-gray-800"
                  // sanitized on write (announcements' allow-list sanitizer)
                  dangerouslySetInnerHTML={{ __html: page.section.bodyHtml }}
                />
                <div className="mt-6 border-t border-gray-100 pt-3 text-xs text-gray-400">
                  နောက်ဆုံး ပြင်ဆင်ချိန် — {fmtDateTime(page.section.updatedAt)}
                  {page.section.updatedByName ? ` · ${page.section.updatedByName}` : ''}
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

      {tocError && <div className="mt-3 text-sm text-red-600 print:hidden">{tocError}</div>}
    </div>
  );
}
