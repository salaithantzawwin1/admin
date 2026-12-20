import { useCallback, useEffect, useState } from 'react';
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

  const [adding, setAdding] = useState<{ parentId: string | null } | null>(null);
  const [newTitleEn, setNewTitleEn] = useState('');
  const [newTitleMm, setNewTitleMm] = useState('');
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

  const chapters = rows.filter((r) => !r.parentId).sort(byOrder);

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

  const markChecked = async (row: Row) => {
    setBusy(true);
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(row.slug)}/mark-checked`, { method: 'POST' });
      toast('Reviewed အဖြစ် မှတ်ပြီးပါပြီ');
      load();
    } catch (e) {
      toast((e as Error).message || 'မမှတ်နိုင်ပါ', 'error');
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
      .catch((e) => setFeedbackError((e as Error).message || 'မဖတ်နိုင်ပါ'))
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
      .catch((e) => setInboxError((e as Error).message || 'မဖတ်နိုင်ပါ'))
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

  const rowActions = (row: Row, siblings: Row[]) => {
    const at = siblings.findIndex((s) => s.id === row.id);
    return (
      // Two clusters: reorder (icon pair) then the row actions, so the
      // destructive button never sits next to a small arrow.
      <div className="flex flex-wrap items-center justify-end gap-2">
        <div className="inline-flex overflow-hidden rounded-lg border border-gray-200 bg-white" role="group" aria-label="အစီအစဉ် ပြောင်းရန်">
          <button
            type="button"
            title="အပေါ်သို့ ရွှေ့ရန်"
            aria-label={`Move ${row.titleEn} up`}
            disabled={busy || at <= 0}
            onClick={() => move(row, 'up')}
            className="min-h-[36px] min-w-[36px] px-2.5 py-2 text-base text-gray-600 hover:bg-gray-100 disabled:opacity-30"
          >
            ↑
          </button>
          <button
            type="button"
            title="အောက်သို့ ရွှေ့ရန်"
            aria-label={`Move ${row.titleEn} down`}
            disabled={busy || at < 0 || at >= siblings.length - 1}
            onClick={() => move(row, 'down')}
            className="min-h-[36px] min-w-[36px] border-l border-gray-200 px-2.5 py-2 text-base text-gray-600 hover:bg-gray-100 disabled:opacity-30"
          >
            ↓
          </button>
        </div>
        <div className="flex items-center gap-2">
          <Button onClick={() => setEditing(row.slug)}>
            Edit
          </Button>
          <Button variant="ghost" onClick={() => void markChecked(row)} disabled={busy}>
            Reviewed
          </Button>
          <Button variant="danger" onClick={() => setDeleting(row)}>
            Delete
          </Button>
        </div>
      </div>
    );
  };

  return (
    <div>
      <PageHeader
        title="Manual Pages"
        subtitle="အခန်းနှင့် စာမျက်နှာများကို စီစဉ်ပါ — အပြောင်းအလဲပြီးတိုင်း Publish နှိပ်ရန် မမေ့ပါနှင့်"
        actions={
          <>
            <Button variant="ghost" onClick={openInbox} title="စာမျက်နှာအားလုံးမှ ပြဿနာ တင်ပြချက်များ">
              💬 ပြဿနာများ{rows.reduce((n, r) => n + (r.feedbackNotHelpful ?? 0), 0) > 0 ? ` (${rows.reduce((n, r) => n + (r.feedbackNotHelpful ?? 0), 0)})` : ''}
            </Button>
            <Link to="/manual">
              <Button variant="ghost">📖 Open manual</Button>
            </Link>
            <Button onClick={() => openAdd(null)}>+ New chapter</Button>
          </>
        }
      />

      {error && <div className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

      {loading ? (
        <Card className="p-8 text-center text-sm text-gray-400">Loading…</Card>
      ) : chapters.length === 0 ? (
        <Card className="p-6">
          <Empty label="Manual မရှိသေးပါ — “+ New chapter” နှိပ်ပြီး စတင်ပါ" />
        </Card>
      ) : (
        <div className="space-y-3">
          {chapters.map((chapter) => {
            const pages = rows.filter((r) => r.parentId === chapter.id).sort(byOrder);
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
                    {isStale(chapter.lastCheckedAt) && <Badge color="yellow">Stale</Badge>}
                    {feedbackTotal(chapter) > 0 && (
                      <span className="whitespace-nowrap text-xs text-gray-500" title="Reader feedback">👍 {chapter.feedbackHelpful ?? 0} · 👎 {chapter.feedbackNotHelpful ?? 0}</span>
                    )}
                    <button
                      type="button"
                      onClick={() => openFeedback(chapter)}
                      className="min-h-[36px] whitespace-nowrap rounded px-2 py-2 text-xs font-medium text-blue-600 hover:bg-blue-50"
                      title="ပြဿနာ တင်ပြချက် comment များ"
                      aria-label={`Feedback comments for ${titleOf(chapter)}`}
                    >
                      💬 Feedback
                    </button>
                  </div>
                  {/* phone: actions take their own full-width line so the card never scrolls sideways */}
                  <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
                    {rowActions(chapter, chapters)}
                    <Button variant="ghost" onClick={() => openAdd(chapter.id)}>
                      + Page
                    </Button>
                  </div>
                </div>

                {pages.length === 0 ? (
                  <div className="px-3 py-3 text-xs text-gray-400">ဒီအခန်းအောက်တွင် စာမျက်နှာ မရှိသေးပါ</div>
                ) : (
                  <ul className="divide-y divide-gray-50">
                    {pages.map((page) => (
                      <li key={page.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 pl-6">
                        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="text-sm text-gray-700">{titleOf(page)}</span>
                          {page.titleMm && page.titleMm !== page.titleEn && (
                            <span className="truncate text-xs text-gray-400">{page.titleEn}</span>
                          )}
                          <Badge color={page.status === 'PUBLISHED' ? 'green' : 'gray'}>
                            {page.status === 'PUBLISHED' ? 'Published' : 'Draft'}
                          </Badge>
                          {isStale(page.lastCheckedAt) && <Badge color="yellow">Stale</Badge>}
                          {feedbackTotal(page) > 0 && (
                            <span className="whitespace-nowrap text-xs text-gray-500" title="Reader feedback">👍 {page.feedbackHelpful ?? 0} · 👎 {page.feedbackNotHelpful ?? 0}</span>
                          )}
                          <button
                            type="button"
                            onClick={() => openFeedback(page)}
                            className="min-h-[36px] whitespace-nowrap rounded px-2 py-2 text-xs font-medium text-blue-600 hover:bg-blue-50"
                            title="ပြဿနာ တင်ပြချက် comment များ"
                            aria-label={`Feedback comments for ${titleOf(page)}`}
                          >
                            💬 {(page.feedbackNotHelpful ?? 0) > 0 ? `ပြဿနာ ${page.feedbackNotHelpful} ခု` : 'Feedback +'}
                          </button>
                        </div>
                        {rowActions(page, pages)}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {adding && (
        <Modal
          title={adding.parentId ? 'New page' : 'New chapter'}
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
              <span className="mb-1 block text-xs font-medium text-gray-600">ခေါင်းစဉ် (မြန်မာ)</span>
              <Input value={newTitleMm} onChange={(e) => setNewTitleMm(e.target.value)} maxLength={200} placeholder="ကားတောင်းခံခြင်း" />
            </label>
            <p className="text-xs text-gray-500">
              ခေါင်းစဉ် အနည်းဆုံး ၃ လုံး လိုသည်။ ဖန်တီးပြီးပါက Draft အဖြစ် စတင်မည်။ Edit ဖြင့် စာသားထည့်ပြီး Publish လုပ်ပါ။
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
          title="စာမျက်နှာအားလုံး — ပြဿနာ တင်ပြချက်များ"
          onClose={() => setInboxOpen(false)}
          footer={
            <div className="flex justify-end">
              <Button variant="ghost" onClick={() => setInboxOpen(false)}>Close</Button>
            </div>
          }
        >
          <div>
            <p className="mb-2 text-xs text-gray-500">အသစ်မှ အဟောင်းသို့ စီထားသည်။ စာမျက်နှာကို နှိပ်လျှင် ထိုစာမျက်နှာ၏ Feedback ကို ဖတ်နိုင်သည်။</p>
            {inboxLoading ? (
              <div className="py-6 text-center text-sm text-gray-400">Loading…</div>
            ) : inboxError ? (
              <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{inboxError}</div>
            ) : inboxRows.length === 0 ? (
              <div className="py-6 text-center text-sm text-gray-400">ပြဿနာ တင်ပြချက် comment မရှိသေးပါ။</div>
            ) : (
              <ul className="max-h-[55vh] space-y-2 overflow-y-auto">
                {inboxRows.map((f) => {
                  const row = f.slug ? rows.find((r) => r.slug === f.slug) : undefined;
                  return (
                    <li key={f.id} className="rounded-lg border border-gray-100 px-3 py-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
                        <span>{f.helpful ? '👍 အသုံးဝင်သည်' : '👎 ပြဿနာ'}</span>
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
                  ↓ ပိုဟောင်း ကြည့် (Load older)
                </Button>
              </div>
            )}
            {!inboxLoading && inboxRows.length > 0 && (
              <p className="mt-2 text-center text-[11px] text-gray-400">
                ပြသနေသည် {inboxRows.length} ခု{inboxHasMore ? ' · နောက်ထပ် ရှိသေးသည်' : ' · အားလုံး ပြပြီး'}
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
              👍 {feedbackFor.feedbackHelpful ?? 0} · 👎 {feedbackFor.feedbackNotHelpful ?? 0} — comment တစ်ခုချင်းစီကို အသစ်မှ အဟောင်းသို့ စီထားသည်။
            </p>
            {feedbackLoading ? (
              <div className="py-6 text-center text-sm text-gray-400">Loading…</div>
            ) : feedbackError ? (
              <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{feedbackError}</div>
            ) : feedbackRows.length === 0 ? (
              <div className="py-6 text-center text-sm text-gray-400">Comment မရှိသေးပါ။ Vote သာရှိပြီး ပြဿနာ တင်ပြချက် မရှိပါ။</div>
            ) : (
              <ul className="max-h-[50vh] space-y-2 overflow-y-auto">
                {feedbackRows.map((f) => (
                  <li key={f.id} className="rounded-lg border border-gray-100 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
                      <span>{f.helpful ? '👍 အသုံးဝင်သည်' : '👎 ပြဿနာ တင်ပြချက်'}</span>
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
                  ↓ ပိုဟောင်း ကြည့် (Load older)
                </Button>
              </div>
            )}
            {!feedbackLoading && feedbackRows.length > 0 && (
              <p className="mt-2 text-center text-[11px] text-gray-400">
                ပြသနေသည် {feedbackRows.length} ခု{feedbackHasMore ? ' · နောက်ထပ် ရှိသေးသည်' : ' · အားလုံး ပြပြီး'}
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
              ? 'ဒီစာမျက်နှာကို ဖျက်မည်။ ပြန်ယူ၍ မရပါ။'
              : 'ဒီအခန်းကို ဖျက်မည်။ အောက်တွင် စာမျက်နှာ ရှိသေးလျှင် ဖျက်မည် မဟုတ်ပါ။'
          }
          confirmLabel="Delete"
          variant="danger"
          onConfirm={remove}
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  );
}
