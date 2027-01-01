import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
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

interface Insights {
  topViewed: { slug: string; titleEn: string; titleMm: string | null; views: number; status: string }[];
  zeroResultSearches: { query: string; count: number }[];
  searchesTotal: number;
  feedback: {
    helpful: number;
    notHelpful: number;
    comments: number;
    issuePages: { slug: string; titleEn: string; titleMm: string | null; helpful: number; notHelpful: number; status: string }[];
  };
}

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
  lastCheckedByName?: string | null;
  feedbackHelpful?: number;
  feedbackNotHelpful?: number;
}

function isOld(lastCheckedAt?: string | null): boolean {
  if (!lastCheckedAt) return false;
  const ms = Date.now() - new Date(lastCheckedAt).getTime();
  return Number.isFinite(ms) && ms > 180 * 24 * 60 * 60 * 1000;
}

function isStale(lastCheckedAt?: string | null): boolean {
  return !lastCheckedAt || isOld(lastCheckedAt);
}

const byOrder = (a: Row, b: Row) => a.order - b.order || a.titleEn.localeCompare(b.titleEn);
const titleOf = (r: Row) => r.titleMm || r.titleEn;
const feedbackTotal = (r: Row) => (r.feedbackHelpful ?? 0) + (r.feedbackNotHelpful ?? 0);

type ManageTab = 'pages' | 'reminders' | 'insights';
type StatusFilter = 'all' | 'published' | 'stale' | 'never' | 'old';
type SortMode = 'order' | 'oldest' | 'newest';
const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'published', 'stale', 'never', 'old'];
const SORT_MODES: readonly SortMode[] = ['order', 'oldest', 'newest'];
const MANAGE_TABS: { key: ManageTab; label: string }[] = [
  { key: 'pages', label: 'Pages' },
  { key: 'reminders', label: 'Review reminders' },
  { key: 'insights', label: 'Manual insights' },
];


/** "Full Name (username)" when both are known, else whichever exists. */
const reporterLabel = (f: FeedbackRow): string =>
  f.fullName && f.username && f.fullName !== f.username
    ? `${f.fullName} (${f.username})`
    : f.fullName || f.username || 'Unknown user';

export default function ManualManage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const activeTab: ManageTab = tabParam === 'reminders' || tabParam === 'insights' ? tabParam : 'pages';
  const rawStatus = searchParams.get('status');
  const statusFilter: StatusFilter = STATUS_FILTERS.includes(rawStatus as StatusFilter) ? (rawStatus as StatusFilter) : 'all';
  const rawSort = searchParams.get('sort');
  const sortMode: SortMode = SORT_MODES.includes(rawSort as SortMode) ? (rawSort as SortMode) : 'order';
  const q = searchParams.get('q') ?? '';
  const updatePageParams = useCallback((updates: Record<string, string | null>) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [key, value] of Object.entries(updates)) {
        if (value === null || value === '') next.delete(key);
        else next.set(key, value);
      }
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const setQ = (value: string) => updatePageParams({ q: value });
  const setStatusFilter = (value: StatusFilter) => updatePageParams({ status: value === 'all' ? null : value });
  const setSortMode = (value: SortMode) => updatePageParams({ sort: value === 'order' ? null : value });
  const tabRefs = useRef<Record<ManageTab, HTMLButtonElement | null>>({ pages: null, reminders: null, insights: null });
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [insights, setInsights] = useState<Insights | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(true);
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

  const loadInsights = useCallback(() => {
    setInsightsLoading(true);
    api<Insights>('/manual/manage/insights')
      .then((res) => setInsights(res))
      .catch(() => setInsights(null))
      .finally(() => setInsightsLoading(false));
  }, []);

  useEffect(load, [load]);
  useEffect(loadInsights, [loadInsights]);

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
  const matchesStatus = (r: Row) => {
    if (statusFilter === 'all') return true;
    if (statusFilter === 'published') return r.status === 'PUBLISHED';
    if (statusFilter === 'stale') return isStale(r.lastCheckedAt);
    if (statusFilter === 'never') return !r.lastCheckedAt;
    return isOld(r.lastCheckedAt);
  };
  const checkTime = (r: Row) => (r.lastCheckedAt ? new Date(r.lastCheckedAt).getTime() : -1);
  const byReview = (a: Row, b: Row) => {
    if (sortMode === 'oldest') return checkTime(a) - checkTime(b) || byOrder(a, b);
    if (sortMode === 'newest') return checkTime(b) - checkTime(a) || byOrder(a, b);
    return byOrder(a, b);
  };
  const filtersActive = query.length > 0 || statusFilter !== 'all';
  const neverChecked = rows.filter((r) => !r.lastCheckedAt);
  const oldChecked = rows.filter((r) => isOld(r.lastCheckedAt));
  const needReview = [...neverChecked, ...oldChecked].sort((a, b) => checkTime(a) - checkTime(b) || byOrder(a, b));
  type VisibleNode = { row: Row; children: VisibleNode[] };
  const visibleTree = (row: Row, inheritedTextMatch: boolean): VisibleNode | null => {
    const textMatch = inheritedTextMatch || matchesText(row);
    const children = [...childrenOf(row.id)]
      .sort(byReview)
      .map((child) => visibleTree(child, textMatch))
      .filter((child): child is VisibleNode => child !== null);
    if ((textMatch && matchesStatus(row)) || children.length > 0) return { row, children };
    return null;
  };
  const visibleChapters = [...chapters]
    .sort(byReview)
    .map((chapter) => ({ chapter, node: visibleTree(chapter, false) }))
    .filter((entry): entry is { chapter: Row; node: VisibleNode } => entry.node !== null);
  const countVisiblePages = (node: VisibleNode): number =>
    node.children.reduce((n, child) => n + 1 + countVisiblePages(child), 0);
  const visiblePageCount = visibleChapters.reduce((n, entry) => n + countVisiblePages(entry.node), 0);
  const totalPages = rows.filter((r) => r.parentId).length;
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
    updatePageParams({ q: null, status: null });
  };

  const setActiveTab = (tab: ManageTab) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (tab === 'pages') next.delete('tab');
      else next.set('tab', tab);
      return next;
    }, { replace: true });
  };

  const onTabListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const order: ManageTab[] = ['pages', 'reminders', 'insights'];
    const idx = order.indexOf(activeTab);
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % order.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + order.length) % order.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = order.length - 1;
    else return;
    e.preventDefault();
    const next = order[nextIdx];
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  };

  const showStalePages = () => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('tab');
      next.set('status', 'stale');
      return next;
    }, { replace: true });
    requestAnimationFrame(() => tabRefs.current.pages?.focus());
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
            {isOld(page.lastCheckedAt) && (
              <Badge color="yellow" title="Last checked more than 6 months ago">၆ လကျော်</Badge>
            )}
            {page.lastCheckedAt ? (
              <span className="whitespace-nowrap text-xs text-gray-400" title="Last reviewed">
                {page.lastCheckedByName ? `${page.lastCheckedByName} · ` : ''}{fmtDateTime(page.lastCheckedAt)}
              </span>
            ) : (
              <span className="whitespace-nowrap text-xs font-medium text-amber-600">မစစ်ရသေးပါ</span>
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

  const issueCount = rows.reduce((n, r) => n + (r.feedbackNotHelpful ?? 0), 0);

  return (
    <div>
      <PageHeader
        title="Manual Pages"
        subtitle="Organize chapters and pages — remember to Publish after changes"
        actions={
          <>
            <Button variant="ghost" onClick={openInbox} title="Issues reported across all pages">
              💬 Issues{issueCount > 0 ? ` (${issueCount})` : ''}
            </Button>
            <Link to="/manual">
              <Button variant="ghost">📖 Open manual</Button>
            </Link>
            <Button onClick={() => openAdd(null)}>+ New chapter</Button>
          </>
        }
      />

      {error && <div className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

      <div className="mb-3 flex flex-wrap items-center gap-1 border-b border-gray-200" role="tablist" aria-label="Manual manage sections" onKeyDown={onTabListKeyDown}>
        {MANAGE_TABS.map((tab) => {
          const selected = activeTab === tab.key;
          const count = tab.key === 'reminders' ? needReview.length : tab.key === 'insights' ? issueCount : null;
          return (
            <button
              key={tab.key}
              ref={(el) => { tabRefs.current[tab.key] = el; }}
              id={`manage-tab-${tab.key}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`manage-panel-${tab.key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveTab(tab.key)}
              className={`inline-flex min-h-[36px] items-center gap-1.5 border-b-2 px-3 py-1.5 text-sm font-medium transition-colors ${selected ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800'}`}
            >
              {tab.label}
              {count !== null && (tab.key === 'reminders' || count > 0) && (
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${tab.key === 'reminders' ? (count > 0 ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-600') : 'bg-red-50 text-red-700'}`}>
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <section id="manage-panel-pages" role="tabpanel" aria-labelledby="manage-tab-pages" hidden={activeTab !== 'pages'}>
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
              <div className="inline-flex flex-wrap rounded-lg bg-gray-100 p-1 text-xs font-medium" role="group" aria-label="Filter by status">
                {([
                  ['all', 'All', 'Show all chapters and pages'],
                  ['published', 'Published', 'Published chapters and pages only'],
                  ['stale', 'Needs review', 'Not checked yet, or last checked more than 6 months ago (both groups after the divider)'],
                  ['never', 'မစစ်ရသေးပါ', 'Never checked'],
                  ['old', '၆ လကျော်', 'Last checked more than 6 months ago'],
                ] as const).map(([value, label, hint]) => (
                  <Fragment key={value}>
                    {value === 'never' && <span className="mx-1 hidden h-5 w-px self-center bg-gray-300 sm:block" aria-hidden="true" />}
                    <button
                      type="button"
                      title={hint}
                      aria-pressed={statusFilter === value}
                      onClick={() => setStatusFilter(value)}
                      className={`min-h-[32px] rounded-md px-3 py-1 transition-colors ${statusFilter === value ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900'}`}
                    >
                      {label}
                    </button>
                  </Fragment>
                ))}
              </div>
              <label className="flex items-center gap-1.5 text-xs text-gray-600">
                <span>Sort</span>
                <select
                  aria-label="Sort pages by review date"
                  value={sortMode}
                  onChange={(e) => setSortMode(e.target.value as 'order' | 'oldest' | 'newest')}
                  className="min-h-[32px] rounded-lg border border-gray-200 bg-white px-2 text-xs text-gray-700"
                >
                  <option value="order">Tree order</option>
                  <option value="oldest">Oldest check first</option>
                  <option value="newest">Newest check first</option>
                </select>
              </label>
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

      {!loading && chapters.length > 0 && (
        <div className="mb-2 px-3 text-xs text-gray-500" aria-live="polite">
          {filtersActive
            ? `Showing ${visibleChapters.length} of ${chapters.length} chapters · ${visiblePageCount} of ${totalPages} pages`
            : `${chapters.length} chapters · ${totalPages} pages`}
        </div>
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
            const hasChildPages = childrenOf(chapter.id).length > 0;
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
                    {isOld(chapter.lastCheckedAt) && (
                      <Badge color="yellow" title="Last checked more than 6 months ago">၆ လကျော်</Badge>
                    )}
                    {!hasChildPages && <span className="text-xs text-gray-400">No pages yet</span>}
                    {chapter.lastCheckedAt ? (
                      <span className="whitespace-nowrap text-xs text-gray-400" title="Last reviewed">
                        {chapter.lastCheckedByName ? `${chapter.lastCheckedByName} · ` : ''}{fmtDateTime(chapter.lastCheckedAt)}
                      </span>
                    ) : (
                      <span className="whitespace-nowrap text-xs font-medium text-amber-600">မစစ်ရသေးပါ</span>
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

                {hasChildPages && (
                  node.children.length === 0 ? (
                    <div className="px-3 py-3 text-xs text-gray-500">No pages match the current search or filter.</div>
                  ) : (
                    <ul className="divide-y divide-gray-50">
                      {node.children.map((child) => renderPageNode(child, 1))}
                    </ul>
                  )
                )}
              </Card>
            );
          })}
        </div>
      )}
      </section>

      <section id="manage-panel-reminders" role="tabpanel" aria-labelledby="manage-tab-reminders" hidden={activeTab !== 'reminders'}>
        <Card className="p-3">
          {loading ? (
            <div className="py-6 text-center text-sm text-gray-400">Loading…</div>
          ) : chapters.length === 0 ? (
            <div className="text-xs text-gray-500">No manual pages yet. Add a chapter on the Pages tab.</div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold text-gray-900">Review reminders</div>
                  <div className="text-xs text-gray-500">
                    မစစ်ရသေးပါ {neverChecked.length} · ၆ လကျော်ပြီ {oldChecked.length} — စုစုပေါင်း {needReview.length}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {needReview.length > 0 && (
                    <button
                      type="button"
                      onClick={showStalePages}
                      className="min-h-[32px] rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50"
                    >
                      စစ်ဆေးရန်လိုသောစာမျက်နှာများ
                    </button>
                  )}
                </div>
              </div>
              {needReview.length === 0 ? (
                <div className="mt-2 text-xs text-gray-500">အားလုံး စစ်ဆေးပြီးပါပြီ။</div>
              ) : (
                <ul className="mt-2 max-h-[60vh] divide-y divide-gray-100 overflow-y-auto rounded-lg border border-gray-100">
                {needReview.map((row) => (
                  <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <div className="text-sm text-gray-800">
                        {titleOf(row)}
                        <span className="ml-2 text-xs text-gray-400">{rowPath(row)}</span>
                      </div>
                      <div className="text-xs text-gray-500">
                        {row.lastCheckedAt
                          ? `နောက်ဆုံး စစ်ဆေးချိန် — ${fmtDateTime(row.lastCheckedAt)}${isOld(row.lastCheckedAt) ? ' (၆ လ ကျော်ပြီ)' : ''}`
                          : 'မစစ်ရသေးပါ'}
                        {row.lastCheckedByName ? ` · ${row.lastCheckedByName}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setEditing(row.slug)}
                        className="min-h-[32px] rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void markChecked(row)}
                        className="min-h-[32px] rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                      >
                        ✓ Mark reviewed
                      </button>
                    </div>
                  </li>
                ))}
                </ul>
              )}
            </>
          )}
        </Card>
      </section>

      <section id="manage-panel-insights" role="tabpanel" aria-labelledby="manage-tab-insights" hidden={activeTab !== 'insights'}>
        <Card className="p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-sm font-semibold text-gray-900">Manual insights</div>
            <div className="text-xs text-gray-500">
              အများဆုံးကြည့်တဲ့ စာမျက်နှာ · 0 result ရှာမှု · feedback status
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadInsights}
              disabled={insightsLoading}
              className="min-h-[32px] rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50"
            >
              {insightsLoading ? 'Loading…' : '↻ Refresh'}
            </button>
          </div>
        </div>
        {insightsLoading && !insights ? (
            <div className="mt-2 text-xs text-gray-400">Loading insights…</div>
          ) : !insights ? (
            <div className="mt-2 text-xs text-gray-400">Insights မရနိုင်ပါ။ Again စမ်းကြည့်ပါ။</div>
          ) : (
            <div className="mt-3 grid gap-3 lg:grid-cols-3">
              <div className="rounded-lg border border-gray-100 p-2.5">
                <div className="mb-1.5 text-xs font-semibold text-gray-700">အများဆုံးကြည့်တဲ့ စာမျက်နှာ</div>
                {insights.topViewed.length === 0 ? (
                  <div className="text-xs text-gray-400">No page views recorded yet.</div>
                ) : (
                  <ol className="space-y-1">
                    {insights.topViewed.map((v, i) => (
                      <li key={v.slug} className="flex items-center justify-between gap-2 text-xs">
                        <span className="min-w-0 truncate">
                          <span className="mr-1 text-gray-400">{i + 1}.</span>
                          <Link to={`/manual/${v.slug}`} className="text-blue-700 hover:underline">
                            {v.titleMm || v.titleEn}
                          </Link>
                          {v.status !== 'PUBLISHED' && <span className="ml-1 text-gray-400">(draft)</span>}
                        </span>
                        <span className="shrink-0 font-medium text-gray-600">{v.views}</span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
              <div className="rounded-lg border border-gray-100 p-2.5">
                <div className="mb-1.5 text-xs font-semibold text-gray-700">0 result ရှာမှုများ</div>
                {insights.zeroResultSearches.length === 0 ? (
                  <div className="text-xs text-gray-400">No zero-result searches yet.</div>
                ) : (
                  <ul className="space-y-1">
                    {insights.zeroResultSearches.map((s) => (
                      <li key={s.query} className="flex items-center justify-between gap-2 text-xs">
                        <span className="min-w-0 truncate text-gray-700">“{s.query}”</span>
                        <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 font-medium text-amber-700">× {s.count}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mt-1.5 text-[11px] text-gray-400">Recent searches logged: {insights.searchesTotal}</div>
              </div>
              <div className="rounded-lg border border-gray-100 p-2.5">
                <div className="mb-1.5 text-xs font-semibold text-gray-700">Feedback status</div>
                <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-600">
                  <span>👍 {insights.feedback.helpful}</span>
                  <span>👎 {insights.feedback.notHelpful}</span>
                  <span>💬 comments {insights.feedback.comments}</span>
                </div>
                {insights.feedback.issuePages.length === 0 ? (
                  <div className="text-xs text-gray-400">No feedback on pages yet.</div>
                ) : (
                  <ul className="space-y-1">
                    {insights.feedback.issuePages.map((p) => {
                      const row = rows.find((r) => r.slug === p.slug);
                      const badgeClass =
                        p.status === 'Needs attention'
                          ? 'bg-red-50 text-red-700'
                          : p.status === 'Helpful'
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-gray-100 text-gray-600';
                      return (
                        <li key={p.slug} className="flex items-center justify-between gap-2 text-xs">
                          <span className="min-w-0 truncate">
                            {row ? (
                              <button type="button" onClick={() => openFeedback(row)} className="text-left text-blue-700 hover:underline">
                                {p.titleMm || p.titleEn}
                              </button>
                            ) : (
                              <span className="text-gray-700">{p.titleMm || p.titleEn}</span>
                            )}
                            <span className="ml-1 text-gray-400">👍{p.helpful} 👎{p.notHelpful}</span>
                          </span>
                          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${badgeClass}`}>{p.status}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
        )}
        </Card>
      </section>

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
