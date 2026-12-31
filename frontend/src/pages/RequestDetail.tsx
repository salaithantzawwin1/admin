import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api, hasPermission } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader } from '../components/ui';
import { CarPanel, ExpenseList } from '../components/CarPanel';
import { MeetingRoomPanel, type MeetingParticipant } from '../components/MeetingRoomPanel';
import { PurchaseRequestPanel } from '../components/PurchaseRequestPanel';
import { BudgetBlockedModal, budgetBlockFrom, type BudgetBlock } from '../components/BudgetBlockedModal';
import { useLatestRequest } from '../util/latestRequest';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { fmtDate, fmtDateTime } from '../util/yangonTime';
import { useLiveReload } from '../hooks/useLiveReload';
import { NavGlyph } from '../components/NavIcons';
import { TicketLink } from '../components/TicketMedia';

interface ExpenseRow {
  id: string; type: string; amount: string;
  litres?: string | null; description?: string; expenseDate: string;
}

const STATUS_COLORS: Record<string, 'gray' | 'green' | 'red' | 'blue' | 'yellow' | 'teal'> = {
  DRAFT: 'gray',
  SUBMITTED: 'yellow',
  PENDING_APPROVAL: 'yellow',
  APPROVED: 'green',
  REJECTED: 'red',
  CANCELLED: 'gray',
  ON_HOLD: 'yellow',
  IN_PROGRESS: 'blue',
  COMPLETED: 'teal', // distinct from APPROVED green
  CLOSED: 'gray',
};

interface Detail {
  id: string;
  docNumber: string;
  docType: string;
  title: string;
  description?: string;
  status: string;
  currentLevel: number;
  totalLevels: number;
  escalated: boolean;
  createdAt: string;
  requester: { username: string; fullName: string };
  department?: { name: string } | null;
  isOwner: boolean;
  /** P1-4: recorded at submit when the Department Head step uses a fallback */
  fallbackReason?: string | null;
  currentStep?: { roleName: string } | null;
  /** P2-1: the approval chain this request follows (frozen once submitted) */
  workflow?: { id: string; name: string; minAmount: string | number | null; maxAmount: string | number | null } | null;
  actions: {
    id: string; level: number; action: string; comment?: string;
    /** P3-8 (D17): PUBLIC (default) or INTERNAL — the backend already withholds
     *  INTERNAL rows from the requester; this only marks them for other viewers */
    commentVisibility?: string | null;
    /** P2-1 snapshot: the step role that signed, and who the signature acts for */
    roleName?: string | null; actingForId?: string | null;
    previousStatus: string; newStatus: string; createdAt: string;
    approver: { username: string; fullName: string };
  }[];
  attachments: { id: string; filename: string; size: number; createdAt: string }[];
}

/** P2-1: readable amount band of the workflow a request follows. */
function bandLabel(w: { minAmount: string | number | null; maxAmount: string | number | null }) {
  const min = w.minAmount === null ? null : Number(w.minAmount);
  const max = w.maxAmount === null ? null : Number(w.maxAmount);
  const fmt = (v: number) => v.toLocaleString();
  if (min === null && max === null) return 'default band';
  if (min === null) return `\u2264 ${fmt(max as number)} MMK`;
  if (max === null) return `> ${fmt(min)} MMK`;
  return `${fmt(min)} \u2013 ${fmt(max)} MMK`;
}

export default function RequestDetail() {
  const { id } = useParams<{ id: string }>();
  // the same detail page serves the fleet desk (/car-requests/:id) and My Requests
  // (/requests/:id) — the back link has to return to whichever one opened it
  const location = useLocation();
  const inFleetDesk = location.pathname.startsWith('/car-requests');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [comment, setComment] = useState('');
  // P3-8 (D17): tick to hide the comment from the requester on approve/reject.
  // Unticked (the default) is PUBLIC. Return never sends it: the server keeps
  // a RETURN comment visible, because it is the revision instruction.
  const [internalComment, setInternalComment] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  // detail tabs under the trip panel: Expenses / Approval History / Attachments.
  // Default: Expenses once the trip started, Approval History while pending.
  // The default is recomputed for EVERY request (reset below) — a stale pick
  // from the previous request must never carry over.
  const [tab, setTab] = useState<'expenses' | 'history' | 'participants' | 'attachments'>('history');
  // Expenses are fetched in exactly one place — here. CarPanel never touches
  // the endpoint in tab mode, so the badge shows the true count before the
  // Expenses tab is ever opened, and the tab body reads the same state.
  const [expenses, setExpenses] = useState<ExpenseRow[]>([]);
  const [expenseForm, setExpenseForm] = useState({ type: 'FUEL', amount: '', litres: '', description: '' });
  // MeetingRoomPanel reports the participants from its single meeting request
  // fetch; the tab badge and body reuse that data instead of fetching again.
  const [meetingParticipants, setMeetingParticipants] = useState<MeetingParticipant[]>([]);
  const selectTab = (t: 'expenses' | 'history' | 'participants' | 'attachments') => { setTab(t); };
  // reset: a new request id always re-derives the default tab — IN_PROGRESS /
  // COMPLETED car trip → Expenses, everything else → Approval History. Runs on
  // every detail load of a NEW id only, so an in-page status change keeps the
  // user's pick.
  const tabForRequest = useRef<string | null>(null);
  useEffect(() => {
    if (!id || !detail) return;
    if (tabForRequest.current === id) return;
    tabForRequest.current = id;
    setExpenses([]);
    setExpenseForm({ type: 'FUEL', amount: '', litres: '', description: '' });
    setMeetingParticipants([]);
    setTab(detail.docType === 'CAR_REQUEST' && ['IN_PROGRESS', 'COMPLETED'].includes(detail.status) ? 'expenses' : 'history');
  }, [id, detail?.docType, detail?.status]);
  // the single expenses fetch: on mount / request change for car requests
  // (NOT gated on the tab) so the badge is right from the first paint, and
  // again after every add. No assignment yet → the endpoint just errors and
  // the list stays empty.
  const loadLatest = useLatestRequest();
  const expensesLatest = useLatestRequest();
  const loadExpenses = useCallback(() => {
    if (!id || detail?.docType !== 'CAR_REQUEST') return;
    const still = expensesLatest.begin();
    api<ExpenseRow[]>(`/cars/requests/${id}/expenses`).then((rows) => { if (still()) setExpenses(rows); }).catch(() => {});
  }, [id, detail?.docType, expensesLatest]);
  useEffect(() => { loadExpenses(); }, [loadExpenses]);
  const addExpense = async () => {
    if (!id || !expenseForm.amount) return;
    setError('');
    try {
      await api(`/cars/requests/${id}/expenses`, {
        method: 'POST',
        body: {
          ...expenseForm,
          amount: Number(expenseForm.amount),
          litres: expenseForm.type === 'FUEL' && expenseForm.litres ? Number(expenseForm.litres) : undefined,
        },
      });
      setExpenseForm({ type: 'FUEL', amount: '', litres: '', description: '' });
      loadExpenses();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };
  // §9 budget block — friendly explain modal instead of a raw 409 message
  const [budgetBlock, setBudgetBlock] = useState<BudgetBlock | null>(null);
  // ⌛ past-window guard: approving a car request whose trip window already ended
  // gets an explicit warning first (allowed, but must be deliberate)
  const [confirmPastApprove, setConfirmPastApprove] = useState<{ start: string; end: string } | null>(null);
  // future car request: confirm the requested date range before approving
  const [confirmFutureApprove, setConfirmFutureApprove] = useState<{ start: string; end: string } | null>(null);

  const load = useCallback(() => {
    if (!id) return;
    const still = loadLatest.begin();
    api<Detail>(`/requests/${id}`)
      .then((d) => { if (still()) setDetail(d); })
      .catch((e) => { if (still()) setError(e.message); });
  }, [id, loadLatest]);

  useEffect(load, [load]);

  // auto-refresh: status/assignment changes appear without manual reload
  useEffect(() => {
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  // live push: an approve / reject / return / shift done in ANOTHER tab repaints
  // this header now instead of waiting for the next poll (poll stays as fallback)
  useLiveReload(['request.updated'], (e) => {
    if (!e.requestId || e.requestId === id) load();
  });

  const act = async (action: 'submit' | 'approve' | 'reject' | 'return', force = false) => {
    setError('');
    // a comment is mandatory when rejecting — surface it without a server round-trip
    if (action === 'reject' && !comment.trim()) {
      setError('A comment is required to reject — please type a comment first.');
      return;
    }
    // ⌛ car requests: warn before approving a window that already ended (warn, not block)
    if (action === 'approve' && !force && detail?.docType === 'CAR_REQUEST') {
      try {
        const car = await api<{ startDate?: string; endDate?: string } | null>(`/cars/requests/${id}`);
        if (car?.endDate && new Date(car.endDate).getTime() < Date.now()) {
          setConfirmPastApprove({ start: car.startDate ?? car.endDate, end: car.endDate });
          return;
        }
        if (car?.startDate && new Date(car.startDate).getTime() > Date.now()) {
          setConfirmFutureApprove({ start: car.startDate, end: car.endDate ?? car.startDate });
          return;
        }
      } catch {
        // no car row / no access — fall through and approve exactly as before
      }
    }
    try {
      await api(`/requests/${id}/${action}`, {
        method: 'POST',
        body: {
          comment: comment || undefined,
          // P3-8: only approve/reject carry a visibility; PUBLIC is the server default.
          ...((action === 'approve' || action === 'reject') && internalComment
            ? { commentVisibility: 'INTERNAL' as const }
            : {}),
        },
      });
      setComment('');
      setInternalComment(false);
      load();
    } catch (e) {
      const block = budgetBlockFrom(e);
      if (block) setBudgetBlock(block);
      else setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const cancel = async () => {
    // P1-6: a cancel always needs a written reason (spec S8).
    const reason = window.prompt('Reason for cancelling this request? (required)');
    if (!reason || !reason.trim()) return;
    setError('');
    try {
      await api(`/requests/${id}?reason=${encodeURIComponent(reason.trim())}`, { method: 'DELETE' });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const cancelApprovedPr = async () => {
    const reason = window.prompt('Reason for cancelling this approved purchase request? (required — Administration authorisation)');
    if (!reason || !reason.trim()) return;
    setError('');
    try {
      await api(`/requests/${id}/cancel-approved`, { method: 'POST', body: { reason: reason.trim() } });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const upload = async () => {
    if (!file) return;
    setError('');
    const fd = new FormData();
    fd.append('file', file);
    const token = localStorage.getItem('ams_token');
    try {
      const res = await fetch(`/api/attachments/upload?requestId=${id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      if (!res.ok) throw new Error('Upload failed');
      setFile(null);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Upload failed');
    }
  };

  if (error && !detail) return <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>;
  if (!detail) return <Empty label="Loading…" />;

  // Only a document that is actually waiting on someone gets the Actions card —
  // an approved/in-progress request used to show an empty card and a comment box
  // nobody could submit. The server refuses to let anyone approve their own
  // request, so an owner who holds approvals.act gets the withdraw button instead
  // of three buttons that could only fail.
  const canApprove = detail.status === 'PENDING_APPROVAL' && hasPermission('approvals.act') && !detail.isOwner;
  const canWithdraw = detail.isOwner && detail.status === 'PENDING_APPROVAL';
  // P1-6: an APPROVED PR is cancelled by Administration only (backend enforces).
  const viewerRoles: string[] = (detail as { roles?: string[] }).roles ?? [];
  const isAdminViewer = viewerRoles.includes('ADMINISTRATION') || viewerRoles.includes('SYSTEM_ADMIN');
  const canCancelApprovedPr =
    detail.docType === 'PURCHASE_REQUEST' &&
    (detail.status === 'APPROVED' || detail.status === 'IN_PROGRESS') &&
    isAdminViewer;
  const canSubmitDraft = detail.isOwner && detail.status === 'DRAFT';
  const showActions = canApprove || canWithdraw || canSubmitDraft || canCancelApprovedPr;
  const participantCounts = {
    join: meetingParticipants.filter((p) => p.rsvp === 'JOIN').length,
    busy: meetingParticipants.filter((p) => p.rsvp === 'BUSY').length,
    pending: meetingParticipants.filter((p) => p.rsvp !== 'JOIN' && p.rsvp !== 'BUSY').length,
  };

  return (
    <div className="max-w-6xl">
      <PageHeader
        title={detail.docNumber}
        subtitle={detail.title}
        actions={
          inFleetDesk ? (
            <Link
              to="/car-requests?tab=requests"
              className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm font-medium text-gray-600 hover:bg-gray-50"
            >
              ← Car Requests
            </Link>
          ) : undefined
        }
      />
      {budgetBlock && <BudgetBlockedModal block={budgetBlock} onClose={() => setBudgetBlock(null)} />}
      {confirmPastApprove && (
        <ConfirmDialog
          title="Trip window already ended"
          description={
            <>
              The trip window <b>{fmtDateTime(new Date(confirmPastApprove.start))} → {fmtDateTime(new Date(confirmPastApprove.end))}</b>{' '}
              has already passed. Approve anyway only if the ride really happened — otherwise reject it; stale
              requests are auto-expired 2 hours after the window ends anyway.
            </>
          }
          confirmLabel="Approve anyway"
          onConfirm={async () => {
            setConfirmPastApprove(null);
            await act('approve', true);
          }}
          onClose={() => setConfirmPastApprove(null)}
        />
      )}
      {confirmFutureApprove && (
        <ConfirmDialog
          title="Approve future car request?"
          description={
            <>
              This trip was requested for{' '}
              <b>{fmtDateTime(new Date(confirmFutureApprove.start))} → {fmtDateTime(new Date(confirmFutureApprove.end))}</b>.
              Do you want to approve it?
            </>
          }
          confirmLabel="Approve"
          onConfirm={async () => {
            setConfirmFutureApprove(null);
            await act('approve', true);
          }}
          onClose={() => setConfirmFutureApprove(null)}
        />
      )}

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* Two columns once there is room: what you DO with this request (its car,
          its trip, its history) on the left, the facts and the buttons that move
          it on a sticky rail. Stacked, the summary and an often-empty Actions card
          pushed the actual assignment a full screen down. On phones the rail comes
          first so the status and the approval buttons stay above the fold. */}
      {/* The rail only becomes a rail when there is room for it: the app's own
          sidebar leaves ~460px of content at 768, so a fixed rail there squeezed
          the panel to 170px. Tablets get the two cards side by side instead. */}
      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-6 lg:items-start">
        <aside className="mb-5 grid gap-4 md:grid-cols-2 lg:mb-0 lg:order-2 lg:grid-cols-1 lg:gap-5 lg:sticky lg:top-6">
          {showActions && (
            <Card className="p-4">
              <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase tracking-wide">Actions</h2>
              <div className="flex flex-wrap gap-2 items-center">
                {canSubmitDraft && (
                  <>
                    <Button onClick={() => act('submit')}>Submit for Approval</Button>
                    <Button variant="danger" onClick={cancel}>Delete Draft</Button>
                  </>
                )}
                {canApprove && (
                  <>
                    <Button onClick={() => act('approve')}>Approve</Button>
                    <Button variant="ghost" onClick={() => act('return')}>Return</Button>
                    <Button variant="danger" onClick={() => act('reject')}>Reject</Button>
                  </>
                )}
                {canWithdraw && <Button variant="danger" onClick={cancel}>Cancel Request</Button>}
                {canCancelApprovedPr && <Button variant="danger" onClick={cancelApprovedPr}>Cancel Approved PR (Admin)</Button>}
              </div>
              {canApprove && (
                <>
                  <Input
                    className="mt-3"
                    placeholder="Comment (optional for approve/return, required for reject)"
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                  />
                  <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      className="rounded accent-amber-600"
                      checked={internalComment}
                      onChange={(e) => setInternalComment(e.target.checked)}
                    />
                    Internal comment — hide from requester
                  </label>
                </>
              )}
            </Card>
          )}

          <Card className="p-4">
            <div className="flex items-center justify-between gap-2 mb-3">
              <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Summary</h2>
              <Badge color={STATUS_COLORS[detail.status] ?? 'gray'}>{detail.status}</Badge>
            </div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2.5 text-sm">
              <div>
                <dt className="text-gray-400 text-xs uppercase">Requester</dt>
                <dd className="mt-0.5 font-medium break-words">{detail.requester?.fullName ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-gray-400 text-xs uppercase">Department</dt>
                <dd className="mt-0.5 font-medium break-words">{detail.department?.name ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-gray-400 text-xs uppercase">Level</dt>
                <dd className="mt-0.5 font-medium">{detail.totalLevels ? `${detail.currentLevel}/${detail.totalLevels}` : '—'}</dd>
              </div>
              <div>
                <dt className="text-gray-400 text-xs uppercase">Raised</dt>
                <dd className="mt-0.5 font-medium">{fmtDate(detail.createdAt)}</dd>
              </div>
            </dl>
            {detail.escalated && <div className="mt-3 text-xs text-orange-600"><NavGlyph name="alert" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> This request has been escalated.</div>}
            {detail.fallbackReason && (
              <div className="mt-3 text-xs text-amber-700 bg-amber-50 rounded-lg px-2.5 py-2">{detail.fallbackReason}</div>
            )}
          </Card>
        </aside>

        <div className="lg:order-1 min-w-0">
          {/* A car request always renders its panel. The backend never sent a
              canViewCar flag (so the old canView={detail.canViewCar} was always
              undefined and never hid anything), and hiding it client-side would
              be guesswork: who may read the car row is decided by
              GET /cars/requests/:id, which answers 403 and leaves the panel empty. */}
          {detail.docType === 'CAR_REQUEST' && (
            <CarPanel requestId={detail.id} status={detail.status} isOwner={detail.isOwner} />
          )}

          {detail.docType === 'MEETING_ROOM_REQUEST' && (
            <MeetingRoomPanel
              requestId={detail.id}
              status={detail.status}
              isOwner={detail.isOwner}
              onParticipantsChange={setMeetingParticipants}
            />
          )}

          {detail.docType === 'PURCHASE_REQUEST' && <PurchaseRequestPanel requestId={detail.id} />}

      {/* Expenses / Approval History / Participate members / Attachments as
          badged tabs — the page used to run full cards deep below the trip
          panel. Badges carry the counts; the active tab is underlined. The
          Expenses body (list, total, add form) renders directly inside this
          tab via ExpenseList. */}
      <Card className="p-0 mb-5 overflow-hidden">
        <div role="tablist" aria-label="Request records" className="flex overflow-x-auto border-b border-gray-200">
          {
            [
            { k: 'expenses' as const, label: 'Expenses', count: expenses.length, hide: detail.docType !== 'CAR_REQUEST' },
            { k: 'history' as const, label: 'Approval History', count: detail.actions.length, hide: false },
            { k: 'participants' as const, label: 'Participate members', count: meetingParticipants.length, hide: detail.docType !== 'MEETING_ROOM_REQUEST' },
            { k: 'attachments' as const, label: 'Attachments', count: detail.attachments.length, hide: false },
          ].filter((t) => !t.hide).map((t) => (
            <button
              key={t.k}
              type="button"
              role="tab"
              aria-selected={tab === t.k}
              onClick={() => selectTab(t.k)}
              className={`relative flex shrink-0 items-center gap-1.5 px-4 py-2.5 text-[13px] font-medium whitespace-nowrap transition-colors ${tab === t.k ? 'text-gray-900' : 'text-gray-400 hover:text-gray-600'}`}
            >
              {t.label}
              <span className={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] font-semibold leading-none ${tab === t.k ? 'bg-gold text-gray-900' : 'bg-gray-100 text-gray-500'}`}>
                {t.count}
              </span>
              {tab === t.k && <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-gold" aria-hidden />}
            </button>
          ))}
        </div>
        <div className="p-5">
          {tab === 'expenses' && detail.docType === 'CAR_REQUEST' && (
            <ExpenseList
              expenses={expenses}
              expenseForm={expenseForm}
              setExpenseForm={setExpenseForm}
              canAdd={hasPermission('cars.assign') || detail.isOwner}
              onAdd={addExpense}
              hasTrip={['IN_PROGRESS', 'COMPLETED'].includes(detail.status)}
            />
          )}
          {tab === 'history' && (
            detail.actions.length === 0 ? (
              <p className="text-sm text-gray-400">No actions yet.</p>
            ) : (
              <div>
                {detail.workflow && (
                  <p className="text-xs text-gray-400 mb-2">
                    Chain: {detail.workflow.name} · {bandLabel(detail.workflow)}
                  </p>
                )}
              <ol className="space-y-3">
                {/* phones: level + action share a line, the comment and date go
                    underneath — three fixed columns squeezed a comment to 3 words */}
                {detail.actions.map((a) => (
                  <li key={a.id} className="flex flex-col sm:flex-row gap-1 sm:gap-3 text-sm">
                    <div className="flex items-center gap-2 sm:contents">
                      <span className="sm:w-10 text-gray-400">L{a.level}</span>
                      <span className="font-medium sm:w-28">{a.action}</span>
                      {a.roleName && (
                        <span className="text-[11px] text-gray-500 sm:w-32 truncate" title={a.roleName}>
                          {a.roleName}
                        </span>
                      )}
                    </div>
                    <span className="text-gray-600 flex-1 min-w-0 break-words">
                      {a.approver?.fullName ?? '—'}
                      {a.actingForId && <span className="text-gray-400"> (on behalf)</span>}
                      {a.comment && <span className="text-gray-400"> — “{a.comment}”</span>}
                      {a.commentVisibility === 'INTERNAL' && <span className="text-[11px] font-medium text-amber-700 bg-amber-50 rounded px-1 ml-1">Internal</span>}
                    </span>
                    <span className="text-gray-400 whitespace-nowrap">{fmtDateTime(a.createdAt)}</span>
                  </li>
                ))}
              </ol>
              </div>
            )
          )}
          {tab === 'participants' && (
            meetingParticipants.length === 0 ? (
              <p className="text-sm text-gray-400">No participants yet.</p>
            ) : (
              <>
                <div className="mb-3 text-sm text-gray-600">
                  ✅ {participantCounts.join} Join · ❌ {participantCounts.busy} Busy · ⏳ {participantCounts.pending} Pending
                </div>
                <ul className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
                  {meetingParticipants.map((p) => {
                    const badge = p.rsvp === 'JOIN' ? { label: 'Join', color: 'green' as const } : p.rsvp === 'BUSY' ? { label: 'Busy', color: 'red' as const } : { label: 'Pending', color: 'yellow' as const };
                    return (
                      <li key={p.user.id} className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800">
                        <span className="min-w-0 break-words">{p.user.fullName}</span>
                        <span className="shrink-0"><Badge color={badge.color}>{badge.label}</Badge></span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )
          )}
          {tab === 'attachments' && (
            <>
              {detail.attachments.length === 0 && <p className="text-sm text-gray-400 mb-3">No attachments yet.</p>}
              <ul className="space-y-2 mb-4">
                {detail.attachments.map((a) => (
                  <li key={a.id} className="flex items-center justify-between text-sm">
                    <TicketLink path={`/api/attachments/${a.id}/download`} className="text-blue-600 hover:underline truncate min-w-0 mr-2">{a.filename}</TicketLink>
                    <span className="text-gray-400 shrink-0 whitespace-nowrap">{(a.size / 1024).toFixed(1)} KB</span>
                  </li>
                ))}
              </ul>
              {detail.isOwner && (
                <div className="flex gap-2 items-center">
                  <input type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="text-sm" />
                  <Button variant="ghost" onClick={upload} disabled={!file}>Upload</Button>
                </div>
              )}
            </>
          )}
        </div>
      </Card>
        </div>
      </div>
    </div>
  );
}
