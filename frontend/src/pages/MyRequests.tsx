import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader, Select, Textarea } from '../components/ui';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { BudgetBlockedModal, budgetBlockFrom, type BudgetBlock } from '../components/BudgetBlockedModal';
import { Modal } from '../components/Modal';
import { fmtDate, fmtDateTime } from '../util/yangonTime';
import { NavGlyph } from '../components/NavIcons';
import { useLatestRequest } from '../util/latestRequest';

interface RequestRow {
  id: string;
  docNumber: string;
  docType: string;
  title: string;
  status: string;
  currentLevel: number;
  totalLevels: number;
  createdAt: string;
  requester: { fullName: string };
  department?: { name: string } | null;
  _count?: { attachments: number };
  carRequest?: { startDate?: string; endDate?: string } | null;
}

const STATUS_COLORS: Record<string, 'gray' | 'green' | 'red' | 'blue' | 'yellow' | 'teal'> = {
  DRAFT: 'gray',
  PENDING_APPROVAL: 'yellow',
  APPROVED: 'green',
  IN_PROGRESS: 'blue', // assigned / on the road — was missing, so it fell back to gray
  REJECTED: 'red',
  CANCELLED: 'gray',
  COMPLETED: 'teal', // teal ≠ APPROVED green — finished and approved are visually distinct
  CLOSED: 'gray',
};

export default function MyRequests() {
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState({ title: '', description: '', docType: 'GENERIC_REQUEST' });
  const [formError, setFormError] = useState(''); // create-dialog error
  const navigate = useNavigate();
  // in-app confirm dialog state (replaces window.confirm)
  const [confirming, setConfirming] = useState<{ kind: 'recall' | 'cancelApproved'; id: string } | null>(null);
  // §9 budget block — friendly explain modal instead of a raw 409 message
  const [budgetBlock, setBudgetBlock] = useState<BudgetBlock | null>(null);

  const loadLatest = useLatestRequest();
  const load = useCallback(() => {
    const still = loadLatest.begin();
    api<{ items: RequestRow[] }>('/requests?scope=mine&pageSize=100')
      .then((r) => { if (still()) setRows(r.items); })
      .catch((e) => { if (still()) setError(e.message); });
  }, [loadLatest]);

  useEffect(load, [load]);

  // auto-refresh: status changes appear without manual reload
  useEffect(() => {
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  const create = async () => {
    setFormError('');
    try {
      const created = await api<{ id: string }>('/requests', { method: 'POST', body: form });
      setShowForm(false);
      setForm({ title: '', description: '', docType: 'GENERIC_REQUEST' });
      navigate(`/requests/${created.id}`);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const submit = async (id: string) => {
    setError('');
    try {
      await api(`/requests/${id}/submit`, { method: 'POST' });
      load();
    } catch (e) {
      const block = budgetBlockFrom(e);
      if (block) setBudgetBlock(block);
      else setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const cancel = async (id: string) => {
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

  /** Withdraw a request that is still waiting for approval. */
  const recall = async (id: string) => {
    const reason = window.prompt('Reason for recalling this request? (required)');
    if (!reason || !reason.trim()) throw new Error('A reason is required to recall');
    setError('');
    try {
      await api(`/requests/${id}?reason=${encodeURIComponent(reason.trim())}`, { method: 'DELETE' });
      setConfirming(null);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      throw e; // ConfirmDialog keeps itself open and shows the error inside
    }
  };

  /** Cancel an APPROVED request — Administration frees the room/vehicle/stock afterwards. */
  const cancelApproved = async (id: string) => {
    const reason = window.prompt('Reason for cancelling this approved request? (required)');
    if (!reason || !reason.trim()) throw new Error('A reason is required to cancel');
    setError('');
    try {
      await api(`/requests/${id}/cancel-approved`, { method: 'POST', body: { reason: reason.trim() } });
      setConfirming(null);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      throw e; // ConfirmDialog keeps itself open and shows the error inside
    }
  };

  // min-length hints from the DTO (title ≥ 3, details ≥ 3) — surface as the
  // user types; server-side failures keep the dialog banner
  const titleFieldError = form.title.trim() && form.title.trim().length < 3 ? 'Title must be at least 3 characters' : undefined;
  const descFieldError = form.description.trim() && form.description.trim().length < 3 ? 'Details must be at least 3 characters' : undefined;

  return (
    <div>
      <PageHeader
        title="My Requests"
        subtitle="Requests you have created"
        actions={<Button onClick={() => { setForm({ title: '', description: '', docType: 'GENERIC_REQUEST' }); setFormError(''); setShowForm(true); }}>+ New Request</Button>}
      />

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* New request — dialog (errors show inside) */}
      {showForm && (
        <Modal title="New request" error={formError} onClose={() => { setShowForm(false); setFormError(''); }}>
          <div className="space-y-3">
            <div className="text-xs text-gray-500">
              Creates a draft — you review and submit it on the next page. Car requests have their own form on the Car Requests
              page; office supplies are requested from <b>Inventory → Office supplies</b> with the items and quantities.
            </div>
            <div>
              <label htmlFor="my-requests-request-title" className="block text-xs text-gray-500 mb-1">Request title *</label>
              <Input id="my-requests-request-title" placeholder="e.g. Stationery for September" error={titleFieldError} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            </div>
            <div>
              <label htmlFor="my-requests-request-type" className="block text-xs text-gray-500 mb-1">Request type *</label>
              <Select id="my-requests-request-type" value={form.docType} onChange={(e) => setForm({ ...form, docType: e.target.value })}>
                <option value="GENERIC_REQUEST">General Request</option>
                <option value="MEETING_ROOM_REQUEST">Meeting Room Request</option>
                <option value="TRAVEL_REQUEST">Travel Request</option>
                <option value="MAINTENANCE_REQUEST">Maintenance Request</option>
              </Select>
            </div>
            <div>
              <label htmlFor="my-requests-description-details" className="block text-xs text-gray-500 mb-1">Description / details</label>
              <Textarea id="my-requests-description-details"
                rows={3}
                error={descFieldError}
                placeholder="Details the approver should know"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setShowForm(false)}>Cancel</Button>
              <Button onClick={create} disabled={!form.title}>Create Draft</Button>
            </div>
          </div>
        </Modal>
      )}

      <Card>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
              <th className="px-4 py-3 font-medium">Doc No.</th>
              <th className="px-4 py-3 font-medium">Title</th>
              <th className="px-4 py-3 font-medium">Request Date</th>
              <th className="px-4 py-3 font-medium">Type</th>
              <th className="px-4 py-3 font-medium text-center">Status</th>
              <th className="px-4 py-3 font-medium">Level</th>
              <th className="px-4 py-3 font-medium">Created</th>
              <th className="px-4 py-3 font-medium text-center"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 && <tr><td colSpan={8}><Empty /></td></tr>}
            {rows.map((r) => (
              <tr key={r.id} className="hover:bg-gray-50">
                <td className="px-4 py-3 font-medium">
                  <Link to={`/requests/${r.id}`} className="text-blue-600 hover:underline">{r.docNumber}</Link>
                </td>
                <td className="px-4 py-3">{r.title}</td>
                <td className="px-4 py-3 text-gray-500 whitespace-nowrap text-xs">
                  {r.carRequest?.startDate && r.carRequest?.endDate
                    ? `${fmtDateTime(r.carRequest.startDate)} → ${fmtDateTime(r.carRequest.endDate)}`
                    : '—'}
                </td>
                <td className="px-4 py-3 text-gray-500">{r.docType.replace(/_REQUEST|_/, ' ')}</td>
                <td className="px-4 py-3 text-center"><Badge color={STATUS_COLORS[r.status] ?? 'gray'}>{r.status}</Badge></td>
                <td className="px-4 py-3 text-gray-500">{r.totalLevels ? `${r.currentLevel}/${r.totalLevels}` : '—'}</td>
                <td className="px-4 py-3 text-gray-500 whitespace-nowrap">{fmtDate(r.createdAt)}</td>
                <td className="px-4 py-3 text-center space-x-2">
                  {r.status === 'DRAFT' && (
                    <>
                      <Button variant="ghost" onClick={() => submit(r.id)}>Submit</Button>
                      <Button variant="danger" onClick={() => cancel(r.id)}>Delete</Button>
                    </>
                  )}
                  {(r.status === 'PENDING_APPROVAL' || r.status === 'SUBMITTED') && (
                    <Button variant="ghost" onClick={() => setConfirming({ kind: 'recall', id: r.id })}>↩ Recall</Button>
                  )}
                  {r.status === 'APPROVED' && (r.docType === 'CAR_REQUEST' || r.docType === 'MEETING_ROOM_REQUEST' || r.docType === 'OFFICE_SUPPLY_REQUEST') && (
                    <Button variant="ghost" onClick={() => setConfirming({ kind: 'cancelApproved', id: r.id })}><NavGlyph name="x" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Cancel</Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {confirming?.kind === 'recall' && (
        <ConfirmDialog
          title="Recall this request?"
          description="It will be cancelled and removed from the approver inbox."
          confirmLabel="Recall"
          variant="danger"
          onConfirm={async () => { await recall(confirming.id); }}
          onClose={() => setConfirming(null)}
        />
      )}
      {confirming?.kind === 'cancelApproved' && (
        <ConfirmDialog
          title="Cancel this approved request?"
          description="Administration will be notified to release the room/vehicle/items."
          confirmLabel="Cancel request"
          variant="danger"
          onConfirm={async () => { await cancelApproved(confirming.id); }}
          onClose={() => setConfirming(null)}
        />
      )}
      {budgetBlock && <BudgetBlockedModal block={budgetBlock} onClose={() => setBudgetBlock(null)} />}
    </div>
  );
}
