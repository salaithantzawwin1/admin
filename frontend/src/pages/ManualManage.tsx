import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader } from '../components/ui';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { toast } from '../components/Toast';
import { ManualEditor } from '../components/ManualEditor';
import { fmtDateTime } from '../util/yangonTime';

interface FeedbackRow {
  id: string;
  helpful: boolean;
  comment: string | null;
  username: string | null;
  fullName?: string | null;
  createdAt: string;
  slug?: string;
  titleEn?: string;
  titleMm?: string | null;
}

/**
 * Chapters screen (manual.manage): create a chapter or a page under one,
 * rename through the editor, move a row up/down inside its level, and delete.
 * Deleting a chapter that still has pages is refused by the server, so no
 * page ever disappears by accident.
 */

interface Row {
  id: string;
  slug: string;
  parentId: string | null;
  titleEn: string;
  titleMm: string | null;
  order: number;
  status: string;
  updatedAt: string;
  updatedByName: string | null;
  lastCheckedAt?: string | null;
  feedbackHelpful?: number;
  feedbackNotHelpful?: number;
}

function isStale(lastCheckedAt?: string | null): boolean {
  if (!lastCheckedAt) return true;
  const ms = Date.now() - new Date(lastCheckedAt).getTime();
  return Number.isFinite(ms) && ms > 180 * 24 * 60 * 60 * 1000;
}

const byOrder = (a: Row, b: Row) => a.order - b.order || a.titleEn.localeCompare(b.titleEn);
const titleOf = (r: Row) => r.titleMm || r.titleEn;
const feedbackTotal = (r: Row) => (r.feedbackHelpful ?? 0) + (r.feedbackNotHelpful ?? 0);


/** "Full Name (username)" when both are known, else whichever exists. */
const reporterLabel = (f: FeedbackRow): string =>
  f.fullName && f.username && f.fullName !== f.username
    ? `${f.fullName} (${f.username})`
    : f.fullName || f.username || 'Unknown user';

export default function ManualManage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'published' | 'stale'>('all');
  const [menu, setMenu] = useState<{ row: Row; siblings: Row[]; x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [adding, setAdding] = useState<{ parentId: string | null } | null>(null);
  const [newTitleEn, setNewTitleEn] = useState('');
  const [newTitleMm, setNewTitleMm] = useState('');
  const [moving, setMoving] = useState<Row | null>(null);
  const [moveParentId, setMoveParentId] = useState('');
  const [moveOrder, setMoveOrder] = useState('1');
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Row | null>(null);
  const [feedbackFor, setFeedbackFor] = useState<Row | null>(null);
  const [feedbackRows, setFeedbackRows] = useState<FeedbackRow[]>([]);
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [feedbackError, setFeedbackError] = useState('');
  const [feedbackCursor, setFeedbackCursor] = useState<string | null>(null);
  const [feedbackHasMore, setFeedbackHasMore] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxRows, setInboxRows] = useState<FeedbackRow[]>([]);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxError, setInboxError] = useState('');
  const [inboxCursor, setInboxCursor] = useState<string | null>(null);
  const [inboxHasMore, setInboxHasMore] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    api<Row[]>('/manual/manage/sections')
      .then((res) => {
        setRows(res);
        setError('');
      })
      .catch((e) => setError((e as Error).message || 'Could not load the pages'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  useEffect(() => {
    if (!menu) return;
    const restoreFocus = () => {
      menuTriggerRef.current?.focus();
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest('[data-row-menu]')) return;
      setMenu(null);
      restoreFocus();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMenu(null);
        restoreFocus();
      }
    };
    const onScroll = () => {
      setMenu(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onScroll);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onScroll);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])');
    first?.focus();
  }, [menu]);

  const chapters = rows.filter((r) => !r.parentId).sort(byOrder);
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const childrenOf = (parentId: string | null) => rows.filter((r) => r.parentId === parentId).sort(byOrder);
  const rowPath = (row: Row): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let cur: Row | undefined = row;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(titleOf(cur));
      cur = cur.parentId ? rowById.get(cur.parentId) : undefined;
    }
    return parts.join(' / ');
  };

  const query = q.trim().toLowerCase();
  const matchesText = (r: Row) =>
    !query ||
    titleOf(r).toLowerCase().includes(query) ||
    r.titleEn.toLowerCase().includes(query) ||
    (r.titleMm ?? '').toLowerCase().includes(query);
  const matchesStatus = (r: Row) =>
    statusFilter === 'all' ||
    (statusFilter === 'published' ? r.status === 'PUBLISHED' : isStale(r.lastCheckedAt));
  const filtersActive = query.length > 0 || statusFilter !== 'all';
  type VisibleNode = { row: Row; children: VisibleNode[] };
  const visibleTree = (row: Row, inheritedTextMatch: boolean): VisibleNode | null => {
    const textMatch = inheritedTextMatch || matchesText(row);
    const children = childrenOf(row.id)
      .map((child) => visibleTree(child, textMatch))
      .filter((child): child is VisibleNode => child !== null);
    if ((textMatch && matchesStatus(row)) || children.length > 0) return { row, children };
    return null;
  };
  const visibleChapters = chapters
    .map((chapter) => ({ chapter, node: visibleTree(chapter, false) }))
    .filter((entry): entry is { chapter: Row; node: VisibleNode } => entry.node !== null);
  const addingParent = adding?.parentId ? rowById.get(adding.parentId) : undefined;
  const moveTargets = moving
    ? rows.filter((r) => {
        if (r.id === moving.id) return false;
        const seen = new Set<string>();
        let cur: Row | undefined = r;
        while (cur?.parentId && !seen.has(cur.id)) {
          if (cur.parentId === moving.id) return false;
          seen.add(cur.id);
          cur = rowById.get(cur.parentId);
        }
        return true;
      }).sort((a, b) => rowPath(a).localeCompare(rowPath(b)) || byOrder(a, b))
    : [];
  const moveOrderMax = moving ? rows.filter((r) => r.parentId === moveParentId && r.id !== moving.id).length + 1 : 1;
  const clearFilters = () => {
    setQ('');
    setStatusFilter('all');
  };

  const openAdd = (parentId: string | null) => {
    setNewTitleEn('');
    setNewTitleMm('');
    setAdding({ parentId });
  };

  const create = async () => {
    if (!adding) return;
    setBusy(true);
    try {
      await api('/manual/manage/sections', {
        method: 'POST',
        body: { titleEn: newTitleEn.trim(), titleMm: newTitleMm.trim() || undefined, parentId: adding.parentId ?? undefined },
      });
      toast('Draft page created — edit it and publish');
      setAdding(null);
      load();
    } catch (e) {
      toast((e as Error).message || 'Could not create the page', 'error');
    } finally {
      setBusy(false);
    }
  };

  const move = async (row: Row, direction: 'up' | 'down') => {
    setBusy(true);
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(row.slug)}/move`, { method: 'POST', body: { direction } });
      load();
    } catch (e) {
      toast((e as Error).message || 'Could not move the page', 'error');
    } finally {
      setBusy(false);
    }
  };

  const openMove = (row: Row) => {
    setMoveParentId(row.parentId ?? '');
    const remaining = rows.filter((r) => r.parentId === row.parentId && r.id !== row.id).length;
    setMoveOrder(String(Math.min(Math.max(1, row.order), remaining + 1)));
    setMoving(row);
  };

  const moveToParent = async () => {
    if (!moving || !moveParentId) return;
    setBusy(true);
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(moving.slug)}/move-parent`, {
        method: 'POST',
        body: { parentId: moveParentId, order: Number(moveOrder) || undefined },
      });
      toast('Page moved');
      setMoving(null);
      load();
    } catch (e) {
      toast((e as Error).message || 'Could not move the page', 'error');
    } finally {
      setBusy(false);
    }
  };

  const markChecked = async (row: Row) => {
    setBusy(true);
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(row.slug)}/mark-checked`, { method: 'POST' });
      toast('Marked as reviewed');
      load();
    } catch (e) {
      toast((e as Error).message || 'Could not mark reviewed', 'error');
    } finally {
      setBusy(false);
    }
  };

  /** Page size for one page's problem reports (server: MANUAL_PAGE_FEEDBACK_PAGE). */
  const FEEDBACK_PAGE = 100;

  const loadFeedbackPage = (slug: string, cursor: string | null, append: boolean) => {
    const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    setFeedbackLoading(true);
    api<FeedbackRow[]>(`/manual/manage/sections/${encodeURIComponent(slug)}/feedback${q}`)
      .then((res) => {
        setFeedbackRows((prev) => (append ? [...prev, ...res] : res));
        setFeedbackHasMore(res.length >= FEEDBACK_PAGE);
        if (res.length > 0) setFeedbackCursor(res[res.length - 1].id);
        setFeedbackError('');
      })
      .catch((e) => setFeedbackError((e as Error).message || 'Could not load'))
      .finally(() => setFeedbackLoading(false));
  };

  const openFeedback = (row: Row) => {
    setFeedbackFor(row);
    setFeedbackRows([]);
    setFeedbackCursor(null);
    setFeedbackHasMore(false);
    setFeedbackError('');
    loadFeedbackPage(row.slug, null, false);
  };

  /** Page size for the all-pages inbox (server: MANUAL_FEEDBACK_PAGE). */
  const INBOX_PAGE = 200;

  const loadInboxPage = (cursor: string | null, append: boolean) => {
    const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    setInboxLoading(true);
    api<FeedbackRow[]>(`/manual/manage/feedback${q}`)
      .then((res) => {
        setInboxRows((prev) => (append ? [...prev, ...res] : res));
        setInboxHasMore(res.length >= INBOX_PAGE);
        if (res.length > 0) setInboxCursor(res[res.length - 1].id);
        setInboxError('');
      })
      .catch((e) => setInboxError((e as Error).message || 'Could not load'))
      .finally(() => setInboxLoading(false));
  };

  const openInbox = () => {
    setInboxOpen(true);
    setInboxRows([]);
    setInboxCursor(null);
    setInboxHasMore(false);
    setInboxError('');
    loadInboxPage(null, false);
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(deleting.slug)}`, { method: 'DELETE' });
      toast('Page deleted');
      setDeleting(null);
      load();
    } catch (e) {
      toast((e as Error).message || 'Could not delete the page', 'error');
    } finally {
      setBusy(false);
    }
  };

  const openRowMenu = (e: ReactMouseEvent<HTMLButtonElement>, row: Row, siblings: Row[]) => {
    e.stopPropagation();
    if (menu?.row.id === row.id) {
      setMenu(null);
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    menuTriggerRef.current = e.currentTarget;
    const width = 192;
    const x = Math.max(8, Math.min(window.innerWidth - width - 8, r.right - width));
    const y = Math.max(8, Math.min(r.bottom + 4, window.innerHeight - 190));
    setMenu({ row, siblings, x, y });
  };

  const closeMenu = () => {
    setMenu(null);
    menuTriggerRef.current?.focus();
  };

  const moveMenuFocus = (step: 1 | -1 | 'first' | 'last') => {
    const root = menuRef.current;
    if (!root) return;
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'));
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = 0;
    if (step === 'first') next = 0;
    else if (step === 'last') next = items.length - 1;
    else if (current < 0) next = step === 1 ? 0 : items.length - 1;
    else next = (current + step + items.length) % items.length;
    items[next].focus();
  };

  const rowMenuButton = (row: Row, siblings: Row[]) => {
    const open = menu?.row.id === row.id;
    return (
      <div className="relative" data-row-menu>
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`More actions for ${titleOf(row)}`}
          title="More actions"
          onClick={(e) => openRowMenu(e, row, siblings)}
          className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-gray-300 bg-white text-lg leading-none text-gray-600 transition-colors hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-gold"
        >
          ⋯
        </button>
      </div>
    );
  };

  const menuItemCls =
    'flex min-h-[36px] w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gold disabled:cursor-not-allowed disabled:opacity-40';

  const renderRowMenu = () => {
    if (!menu) return null;
    const { row, siblings, x, y } = menu;
    const at = siblings.findIndex((s) => s.id === row.id);
    const itemCls = `${menuItemCls} hover:bg-gray-50 focus:bg-gray-50`;
    return createPortal(
      <div
        ref={menuRef}
        role="menu"
        data-row-menu
        aria-label={`Actions for ${titleOf(row)}`}
        aria-orientation="vertical"
        style={{ position: 'fixed', left: x, top: y, width: 192, zIndex: 60 }}
        className="rounded-lg border border-gray-200 bg-white py-1 shadow-lg"
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            moveMenuFocus(1);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            moveMenuFocus(-1);
          } else if (e.key === 'Home') {
            e.preventDefault();
            moveMenuFocus('first');
          } else if (e.key === 'End') {
            e.preventDefault();
            moveMenuFocus('last');
          } else if (e.key === 'Tab') {
            e.preventDefault();
            moveMenuFocus(e.shiftKey ? -1 : 1);
          }
        }}
      >
        <button type="button" role="menuitem" disabled={busy} onClick={() => { closeMenu(); void markChecked(row); }} className={itemCls}>
          ✓ Mark reviewed
        </button>
        <button type="button" role="menuitem" disabled={busy || at <= 0} onClick={() => { closeMenu(); void move(row, 'up'); }} className={itemCls}>
          ↑ Move up
        </button>
        <button type="button" role="menuitem" disabled={busy || at < 0 || at >= siblings.length - 1} onClick={() => { closeMenu(); void move(row, 'down'); }} className={itemCls}>
          ↓ Move down
        </button>
        {row.parentId && (
          <button type="button" role="menuitem" disabled={busy} onClick={() => { closeMenu(); openMove(row); }} className={itemCls}>
            ↪ Move to…
          </button>
        )}
        <div className="my-1 border-t border-gray-100" />
        <button type="button" role="menuitem" onClick={() => { closeMenu(); setDeleting(row); }} className={`${menuItemCls} font-medium text-red-600 hover:bg-red-50 focus:bg-red-50`}>
          🗑 Delete
        </button>
      </div>,
      document.body,
    );
  };

  const renderPageNode = (node: VisibleNode, depth: number) => {
    const page = node.row;
    const siblings = childrenOf(page.parentId);
    return (
      <li key={page.id}>
        <div
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2 pr-3"
          style={{ paddingLeft: 24 + Math.max(0, depth - 1) * 20 }}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm text-gray-700">{titleOf(page)}</span>
            {page.titleMm && page.titleMm !== page.titleEn && (
              <span className="truncate text-xs text-gray-400">{page.titleEn}</span>
            )}
            <Badge color={page.status === 'PUBLISHED' ? 'green' : 'gray'}>
              {page.status === 'PUBLISHED' ? 'Published' : 'Draft'}
            </Badge>
            {isStale(page.lastCheckedAt) && (
              <Badge color="yellow" title="Not checked for more than 6 months">Stale</Badge>
            )}
            {feedbackTotal(page) > 0 && (
              <span className="whitespace-nowrap text-xs text-gray-500" title="Reader feedback">👍 {page.feedbackHelpful ?? 0} · 👎 {page.feedbackNotHelpful ?? 0}</span>
            )}
            <button
              type="button"
              onClick={() => openFeedback(page)}
              className="min-h-[36px] whitespace-nowrap rounded px-2 py-2 text-xs font-medium text-blue-600 hover:bg-blue-50"
              title="Issue comments"
              aria-label={`Feedback comments for ${titleOf(page)}`}
            >
              💬 {(page.feedbackNotHelpful ?? 0) > 0 ? `Issues ${page.feedbackNotHelpful}` : 'Feedback +'}
            </button>
          </div>
          <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
            <Button onClick={() => setEditing(page.slug)}>Edit</Button>
            <Button variant="ghost" onClick={() => openAdd(page.id)}>
              + Sub-page
            </Button>
            {rowMenuButton(page, siblings)}
          </div>
        </div>
        {node.children.length > 0 && (
          <ul className="divide-y divide-gray-50 border-t border-gray-50">
            {node.children.map((child) => renderPageNode(child, depth + 1))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <div>
      <PageHeader
        title="Manual Pages"
        subtitle="Organize chapters and pages — remember to Publish after changes"
        actions={
          <>
            <Button variant="ghost" onClick={openInbox} title="Issues reported across all pages">
              💬 Issues{rows.reduce((n, r) => n + (r.feedbackNotHelpful ?? 0), 0) > 0 ? ` (${rows.reduce((n, r) => n + (r.feedbackNotHelpful ?? 0), 0)})` : ''}
            </Button>
            <Link to="/manual">
              <Button variant="ghost">📖 Open manual</Button>
            </Link>
            <Button onClick={() => openAdd(null)}>+ New chapter</Button>
          </>
        }
      />

      {error && <div className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

      {!loading && chapters.length > 0 && (
        <Card className="mb-3 p-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative w-full sm:max-w-xs">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400" aria-hidden="true">🔍</span>
              <Input
                type="search"
                aria-label="Search chapters and pages"
                placeholder="Search chapters or pages…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="!pl-9"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg bg-gray-100 p-1 text-xs font-medium" role="group" aria-label="Filter by status">
                {([['all', 'All'], ['published', 'Published'], ['stale', 'Stale']] as const).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={statusFilter === value}
                    onClick={() => setStatusFilter(value)}
                    className={`min-h-[32px] rounded-md px-3 py-1 transition-colors ${statusFilter === value ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {filtersActive && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="min-h-[32px] rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50"
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </Card>
      )}

      {loading ? (
        <Card className="p-8 text-center text-sm text-gray-400">Loading…</Card>
      ) : chapters.length === 0 ? (
        <Card className="p-6">
          <Empty label="No manual yet" />
          <div className="flex justify-center pb-4">
            <Button onClick={() => openAdd(null)}>+ New chapter</Button>
          </div>
        </Card>
      ) : visibleChapters.length === 0 ? (
        <Card className="p-6">
          <Empty label="No chapters or pages match your search." />
          <div className="flex justify-center pb-4">
            <Button variant="ghost" onClick={clearFilters}>
              Clear search and filters
            </Button>
          </div>
        </Card>
      ) : (
        <div className="space-y-3">
          {visibleChapters.map(({ chapter, node }) => {
            return (
              <Card key={chapter.id} className="p-0">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-gray-100 px-3 py-2.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm font-semibold text-gray-900">{titleOf(chapter)}</span>
                    {chapter.titleMm && chapter.titleMm !== chapter.titleEn && (
                      <span className="truncate text-xs text-gray-400">{chapter.titleEn}</span>
                    )}
                    <Badge color={chapter.status === 'PUBLISHED' ? 'green' : 'gray'}>
                      {chapter.status === 'PUBLISHED' ? 'Published' : 'Draft'}
                    </Badge>
                    {isStale(chapter.lastCheckedAt) && (
                      <Badge color="yellow" title="Not checked for more than 6 months">Stale</Badge>
                    )}
                    {feedbackTotal(chapter) > 0 && (
                      <span className="whitespace-nowrap text-xs text-gray-500" title="Reader feedback">👍 {chapter.feedbackHelpful ?? 0} · 👎 {chapter.feedbackNotHelpful ?? 0}</span>
                    )}
                    <button
                      type="button"
                      onClick={() => openFeedback(chapter)}
                      className="min-h-[36px] whitespace-nowrap rounded px-2 py-2 text-xs font-medium text-blue-600 hover:bg-blue-50"
                      title="Issue comments"
                      aria-label={`Feedback comments for ${titleOf(chapter)}`}
                    >
                      💬 Feedback
                    </button>
                  </div>
                  {/* phone: actions take their own full-width line so the card never scrolls sideways */}
                  <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
                    <Button onClick={() => setEditing(chapter.slug)}>Edit</Button>
                    <Button variant="ghost" onClick={() => openAdd(chapter.id)}>
                      + Page
                    </Button>
                    {rowMenuButton(chapter, chapters)}
                  </div>
                </div>

                {childrenOf(chapter.id).length === 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 px-3 py-3 text-xs text-gray-500">
                    <span>No pages yet —</span>
                    <button
                      type="button"
                      onClick={() => openAdd(chapter.id)}
                      className="font-medium text-blue-600 hover:underline"
                    >
                      + Add first page
                    </button>
                  </div>
                ) : node.children.length === 0 ? (
                  <div className="px-3 py-3 text-xs text-gray-500">No pages match the current search or filter.</div>
                ) : (
                  <ul className="divide-y divide-gray-50">
                    {node.children.map((child) => renderPageNode(child, 1))}
                  </ul>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {moving && (
        <Modal
          title={`Move “${titleOf(moving)}”`}
          onClose={() => setMoving(null)}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setMoving(null)}>
                Cancel
              </Button>
              <Button disabled={busy || !moveParentId} onClick={moveToParent}>
                {busy ? 'Moving…' : 'Move page'}
              </Button>
            </div>
          }
        >
          <div className="space-y-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-600">New parent</span>
              <select
                value={moveParentId}
                onChange={(e) => {
                  const next = e.target.value;
                  setMoveParentId(next);
                  const max = rows.filter((r) => r.parentId === next && r.id !== moving.id).length + 1;
                  setMoveOrder((cur) => String(Math.min(Math.max(1, Number(cur) || max), max)));
                }}
                className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
              >
                {moveTargets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {rowPath(target)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-600">Position under parent</span>
              <select
                value={moveOrder}
                onChange={(e) => setMoveOrder(e.target.value)}
                className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
              >
                {Array.from({ length: moveOrderMax }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={String(n)}>
                    {n === moveOrderMax ? 'At the end' : `Position ${n}`}
                  </option>
                ))}
              </select>
            </label>
            <p className="text-xs text-gray-500">
              Pages can sit under a chapter or any page, at any depth.
            </p>
          </div>
        </Modal>
      )}

      {adding && (
        <Modal
          title={adding.parentId ? (addingParent?.parentId ? 'New sub-page' : 'New page') : 'New chapter'}
          onClose={() => setAdding(null)}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setAdding(null)}>
                Cancel
              </Button>
              <Button disabled={busy || newTitleEn.trim().length < 3} onClick={create}>
                {busy ? 'Creating…' : 'Create as draft'}
              </Button>
            </div>
          }
        >
          <div className="space-y-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-600">Title (English)</span>
              <Input value={newTitleEn} onChange={(e) => setNewTitleEn(e.target.value)} maxLength={200} placeholder="Car Request" />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-600">Title (Myanmar)</span>
              <Input value={newTitleMm} onChange={(e) => setNewTitleMm(e.target.value)} maxLength={200} placeholder="e.g. Car request" />
            </label>
            <p className="text-xs text-gray-500">
              Title needs at least 3 characters. Created as a draft. Add content in Edit, then Publish.
            </p>
          </div>
        </Modal>
      )}

      {editing && (
        <ManualEditor
          slug={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            // Refresh the list; the editor stays open until Close.
            load();
          }}
        />
      )}

      {inboxOpen && (
        <Modal
          title="Issues across all pages"
          onClose={() => setInboxOpen(false)}
          footer={
            <div className="flex justify-end">
              <Button variant="ghost" onClick={() => setInboxOpen(false)}>Close</Button>
            </div>
          }
        >
          <div>
            <p className="mb-2 text-xs text-gray-500">Newest first. Click a page to read its feedback.</p>
            {inboxLoading ? (
              <div className="py-6 text-center text-sm text-gray-400">Loading…</div>
            ) : inboxError ? (
              <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{inboxError}</div>
            ) : inboxRows.length === 0 ? (
              <div className="py-6 text-center text-sm text-gray-400">No issue comments yet.</div>
            ) : (
              <ul className="max-h-[55vh] space-y-2 overflow-y-auto">
                {inboxRows.map((f) => {
                  const row = f.slug ? rows.find((r) => r.slug === f.slug) : undefined;
                  return (
                    <li key={f.id} className="rounded-lg border border-gray-100 px-3 py-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
                        <span>{f.helpful ? '👍 Helpful' : '👎 Issue'}</span>
                        <span title={f.username ? `Login: ${f.username}` : undefined}>· {reporterLabel(f)}</span>
                        <span>· {fmtDateTime(f.createdAt)}</span>
                        {row ? (
                          <button
                            type="button"
                            className="min-h-[28px] rounded bg-gray-100 px-2 py-1 font-medium text-gray-700 hover:bg-gray-200"
                            onClick={() => { setInboxOpen(false); openFeedback(row); }}
                          >
                            📄 {row.titleMm || row.titleEn}
                          </button>
                        ) : f.slug ? <span>· {f.slug}</span> : null}
                      </div>
                      <p className="mt-1 whitespace-pre-wrap text-sm text-gray-800">{f.comment}</p>
                    </li>
                  );
                })}
              </ul>
            )}
            {!inboxLoading && !inboxError && inboxHasMore && (
              <div className="mt-2 flex justify-center">
                <Button variant="ghost" onClick={() => loadInboxPage(inboxCursor, true)}>
                  ↓ Load older
                </Button>
              </div>
            )}
            {!inboxLoading && inboxRows.length > 0 && (
              <p className="mt-2 text-center text-[11px] text-gray-400">
                Showing {inboxRows.length}{inboxHasMore ? ' · more available' : ' · all shown'}
              </p>
            )}
          </div>
        </Modal>
      )}

      {feedbackFor && (
        <Modal
          title={`Feedback — ${titleOf(feedbackFor)}`}
          onClose={() => setFeedbackFor(null)}
          footer={
            <div className="flex justify-end">
              <Button variant="ghost" onClick={() => setFeedbackFor(null)}>Close</Button>
            </div>
          }
        >
          <div>
            <p className="mb-2 text-xs text-gray-500">
              👍 {feedbackFor.feedbackHelpful ?? 0} · 👎 {feedbackFor.feedbackNotHelpful ?? 0} — comments, newest first
            </p>
            {feedbackLoading ? (
              <div className="py-6 text-center text-sm text-gray-400">Loading…</div>
            ) : feedbackError ? (
              <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{feedbackError}</div>
            ) : feedbackRows.length === 0 ? (
              <div className="py-6 text-center text-sm text-gray-400">No comments. Only votes, no issue reports.</div>
            ) : (
              <ul className="max-h-[50vh] space-y-2 overflow-y-auto">
                {feedbackRows.map((f) => (
                  <li key={f.id} className="rounded-lg border border-gray-100 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
                      <span>{f.helpful ? '👍 Helpful' : '👎 Issue report'}</span>
                      <span title={f.username ? `Login: ${f.username}` : undefined}>· {reporterLabel(f)}</span>
                      <span>· {fmtDateTime(f.createdAt)}</span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-sm text-gray-800">{f.comment}</p>
                  </li>
                ))}
              </ul>
            )}
            {!feedbackLoading && !feedbackError && feedbackHasMore && (
              <div className="mt-2 flex justify-center">
                <Button variant="ghost" onClick={() => feedbackFor && loadFeedbackPage(feedbackFor.slug, feedbackCursor, true)}>
                  ↓ Load older
                </Button>
              </div>
            )}
            {!feedbackLoading && feedbackRows.length > 0 && (
              <p className="mt-2 text-center text-[11px] text-gray-400">
                Showing {feedbackRows.length}{feedbackHasMore ? ' · more available' : ' · all shown'}
              </p>
            )}
          </div>
        </Modal>
      )}

      {deleting && (
        <ConfirmDialog
          title={`Delete “${titleOf(deleting)}”?`}
          description={
            deleting.parentId
              ? rows.some((r) => r.parentId === deleting.id)
                ? 'This page has sub-pages. Delete or move them first.'
                : 'Delete this page. This cannot be undone.'
              : 'Delete this chapter. Not allowed if pages remain under it.'
          }
          confirmLabel="Delete"
          variant="danger"
          onConfirm={remove}
          onClose={() => setDeleting(null)}
        />
      )}

      {renderRowMenu()}
    </div>
  );
}
