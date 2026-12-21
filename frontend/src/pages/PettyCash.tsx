import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, hasPermission, getToken } from '../api';
import { PageHeader, Card, Button, Input, Select, Table, Empty, Badge } from '../components/ui';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { toast } from '../components/Toast';
import { NavGlyph } from '../components/NavIcons';
import { useLatestRequest } from '../util/latestRequest';

interface Txn {
  id: string;
  code: string;
  date: string;
  type: 'TOPUP' | 'EXPENSE';
  amount: string;
  payee?: string | null;
  description?: string | null;
  account?: { code?: string | null; name: string } | null;
  createdBy?: { username: string; fullName?: string } | null;
  /** v2 P1-1: the bill this entry settled, when it settled one */
  invoice?: { id: string; invoiceNumber: string } | null;
  payment?: { id: string; paymentNumber: string; invoiceId: string } | null;
}

interface Totals { topup: number; expense: number; balance: number }

interface Account { id: string; code?: string | null; name: string }

// Single entry point (SPEND_ENTRY_PLAN section 3): this form is TOPUP only.
// EXPENSE rows are written on the Spend Entry page (/spend) — typing the same
// expense in both places counted the money twice.
const emptyForm = { amount: '', date: '', payee: '', accountId: '', description: '' };

const money = (v: string | number) => Number(v ?? 0).toLocaleString();

export default function PettyCash() {
  const canManage = hasPermission('pettycash.manage');
  const [items, setItems] = useState<Txn[]>([]);
  const [totals, setTotals] = useState<Totals>({ topup: 0, expense: 0, balance: 0 });
  // unfiltered balance — "cash on hand" must not follow the list filters
  const [cashBalance, setCashBalance] = useState(0);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [type, setType] = useState('');
  // P2-2: deep link from a vehicle expense delete dialog (?code=PC-…)
  const [searchParams, setSearchParams] = useSearchParams();
  const codeFilter = searchParams.get('code')?.trim() ?? '';
  const clearCode = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('code');
    setSearchParams(next);
  };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<typeof emptyForm | null>(null);
  const [formError, setFormError] = useState('');
  const [formBusy, setFormBusy] = useState(false);
  const [toDelete, setToDelete] = useState<Txn | null>(null);

  const loadLatest = useLatestRequest();
  const cashLatest = useLatestRequest();
  const accountsLatest = useLatestRequest();

  const load = useCallback(async () => {
    const still = loadLatest.begin();
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      if (type) params.set('type', type);
      if (codeFilter) params.set('code', codeFilter);
      const data = await api<{ items: Txn[]; totals: Totals }>(`/petty-cash?${params.toString()}`);
      if (!still()) return;
      setItems(data.items);
      setTotals(data.totals);
      // only an unfiltered read knows the whole float (mount, or filters cleared);
      // it also supersedes any refreshCash still in flight (newest wins)
      if (!from && !to && !type && !codeFilter) { cashLatest.begin(); setCashBalance(data.totals.balance); }
    } catch (e) {
      if (still()) setError(e instanceof Error ? e.message : 'Failed to load petty cash');
    } finally {
      setLoading(false);
    }
  }, [from, to, type, codeFilter, cashLatest]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const still = accountsLatest.begin();
    void (async () => {
      try {
        const rows = await api<Account[]>('/procurement/accounts');
        if (still()) setAccounts(rows);
      } catch {
        // account picker optional — the row still records without one
      }
    })();
    return () => { accountsLatest.cancel(); };
  }, [accountsLatest]);

  const openForm = () => {
    setForm({ ...emptyForm });
    setFormError('');
  };

  // keeps "cash on hand" honest after a write even while the list is filtered
  const refreshCash = useCallback(() => {
    const still = cashLatest.begin();
    api<{ totals: Totals }>('/petty-cash')
      .then((d) => { if (still()) setCashBalance(d.totals.balance); })
      .catch(() => undefined);
  }, [cashLatest]);

  const submitForm = async () => {
    if (!form) return;
    setFormError('');
    setFormBusy(true);
    try {
      await api('/petty-cash', {
        method: 'POST',
        body: {
          type: 'TOPUP',
          amount: Number(form.amount),
          date: form.date || undefined,
          payee: form.payee || undefined,
          accountId: form.accountId || undefined,
          description: form.description || undefined,
        },
      });
      toast('Petty cash top-up recorded');
      setForm(null);
      await load();
      refreshCash();
    } catch (e) {
      // a rejected entry (bad date, unknown account, server rule) must be visible
      // in the form the user is still looking at
      setFormError(e instanceof Error ? e.message : 'Could not record the entry');
    } finally {
      setFormBusy(false);
    }
  };

  const downloadCsv = async () => {
    try {
      const params = new URLSearchParams();
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const res = await fetch(`/api/petty-cash/csv?${params.toString()}`, { headers: { Authorization: `Bearer ${getToken()}` } });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `petty-cash-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    }
  };

  const amountColor = (t: string) => (t === 'TOPUP' ? 'text-green-700' : 'text-red-700');
  // the tiles read the filtered rows, so they are not the lifetime ledger totals
  const usingFilters = Boolean(from || to || type || codeFilter);

  return (
    <div>
      <PageHeader
        title="Petty Cash"
        subtitle="Append-only ledger — balance is always Σ top-ups − Σ expenses"
        actions={
          <>
            <Button variant="ghost" onClick={() => void downloadCsv()}><NavGlyph name="download" className="mr-1 inline-block h-4 w-4 align-[-2px]" />CSV</Button>
            {canManage && <Button onClick={openForm}>+ Top-up</Button>}
            <Link to="/spend" className="text-sm text-blue-700 hover:underline self-center">Record a spend →</Link>
          </>
        }
      />

      {/* totals */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
        <Card className="p-4">
          <div className="text-xs text-gray-500 uppercase tracking-wide">Top-ups{usingFilters ? ' (in range)' : ''}</div>
          <div className="text-xl font-bold text-green-700 mt-1 tabular-nums">{totals.topup.toLocaleString()}</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs text-gray-500 uppercase tracking-wide">Expenses{usingFilters ? ' (in range)' : ''}</div>
          <div className="text-xl font-bold text-red-700 mt-1 tabular-nums">{totals.expense.toLocaleString()}</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs text-gray-500 uppercase tracking-wide">Balance{usingFilters ? ' (in range)' : ''}</div>
          <div className="text-xl font-bold text-gray-900 mt-1 tabular-nums">{totals.balance.toLocaleString()}</div>
          <p className="text-[11px] text-gray-400 mt-1 leading-tight">Advisory — top-ups are not always recorded</p>
        </Card>
      </div>

      {/* filters */}
      <Card className="p-4 mb-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">From</label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">To</label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Type</label>
            <Select value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">All entries</option>
              <option value="TOPUP">Top-ups</option>
              <option value="EXPENSE">Expenses</option>
            </Select>
          </div>
        </div>
      </Card>

      {codeFilter && (
        <div className="mb-4 flex items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
          <span>Showing <span className="font-mono font-medium">{codeFilter}</span> only.</span>
          <button type="button" onClick={clearCode} className="text-blue-700 hover:underline">Show all entries</button>
        </div>
      )}

      {error && !form && !toDelete && (
        <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>
      )}

      <Table head={['CODE', 'DATE', 'TYPE', 'AMOUNT (MMK)', 'PAYEE', 'ACCOUNT', 'DESCRIPTION', 'RECORDED BY', 'ACTIONS']}>
        {loading ? (
          <tr><td colSpan={9}><Empty label="Loading…" /></td></tr>
        ) : items.length === 0 ? (
          <tr><td colSpan={9}><Empty label="No entries in this range" /></td></tr>
        ) : items.map((t) => (
          <tr key={t.id} className="hover:bg-gray-50/60">
            <td className="px-4 py-2.5 font-medium text-gray-900">{t.code}</td>
            <td className="px-4 py-2.5">{new Date(t.date).toISOString().slice(0, 10)}</td>
            <td className="px-4 py-2.5">
              <Badge color={t.type === 'TOPUP' ? 'green' : 'red'}>{t.type}</Badge>
            </td>
            <td className={`px-4 py-2.5 text-right tabular-nums font-medium ${amountColor(t.type)}`}>
              {t.type === 'EXPENSE' ? '−' : '+'}{Number(t.amount).toLocaleString()}
            </td>
            <td className="px-4 py-2.5">
              {t.payee ?? '—'}
              {t.invoice && (
                <div className="text-xs text-gray-500 whitespace-nowrap" title={t.payment ? `paid as ${t.payment.paymentNumber}` : undefined}>
                  → {t.invoice.invoiceNumber}{t.payment ? ` · ${t.payment.paymentNumber}` : ''}
                </div>
              )}
            </td>
            <td className="px-4 py-2.5">{t.account ? `${t.account.code ?? ''} ${t.account.name}` : '—'}</td>
            <td className="px-4 py-2.5 max-w-[280px] truncate" title={t.description ?? ''}>{t.description ?? '—'}</td>
            <td className="px-4 py-2.5 text-gray-500">{t.createdBy?.fullName || t.createdBy?.username || '—'}</td>
            <td className="px-4 py-2.5 text-center">
              {canManage && (
                <Button variant="danger" onClick={() => setToDelete(t)}>Delete</Button>
              )}
            </td>
          </tr>
        ))}
      </Table>

      {/* top-up entry — EXPENSE rows live on the Spend Entry page (/spend) */}
      {form && (
        <Modal
          title="Record petty cash top-up"
          onClose={() => { setForm(null); setFormError(''); }}
          error={formError}
        >
          <div className="space-y-3">
            <p className="text-xs text-gray-500 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2">
              This form only adds cash (top-up). Money paid out is recorded on
              <Link to="/spend" className="text-blue-700 hover:underline"> Spend Entry</Link> — one place, so nothing is counted twice.
            </p>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Amount (MMK) *</label>
              <Input type="number" min={0.01} step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} placeholder="e.g. 50000" />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Date</label>
              <Input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Payee</label>
              <Input value={form.payee} onChange={(e) => setForm({ ...form, payee: e.target.value })} placeholder="Drawn from" />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Account</label>
              <Select value={form.accountId} onChange={(e) => setForm({ ...form, accountId: e.target.value })}>
                <option value="">— none —</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.code ?? ''} {a.name}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Description</label>
              <Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="What the cash was for" />
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => { setForm(null); setFormError(''); }}>Cancel</Button>
            <Button
              disabled={!form.amount || Number(form.amount) <= 0 || formBusy}
              onClick={() => void submitForm()}
            >
              {formBusy ? 'Recording…' : 'Record top-up'}
            </Button>
          </div>
        </Modal>
      )}

      {/* delete — audited correction flow with a required reason (D-9/BR-14) */}
      {toDelete && (
        <ConfirmDialog
          title={`Delete ${toDelete.code}?`}
          description={
            toDelete.payment
              ? `This expense paid ${toDelete.invoice?.invoiceNumber ?? 'an invoice'} (payment ${toDelete.payment.paymentNumber}). Deleting it also deletes that payment and puts the bill back to its previous payment status — both steps are audited. Amount: MMK ${Number(toDelete.amount).toLocaleString()}.`
              : `A monetary entry is never edited — delete (audited) and re-enter the corrected row. Amount: MMK ${Number(toDelete.amount).toLocaleString()} (${toDelete.type}).`
          }
          variant="danger"
          confirmLabel="Delete entry"
          withNote
          noteRequired
          notePlaceholder="Reason for deleting this entry (required — kept in the audit log)"
          onClose={() => setToDelete(null)}
          onConfirm={async (note) => {
            await api(`/petty-cash/${toDelete.id}`, { method: 'DELETE', body: { reason: note } });
            toast('Entry deleted');
            setToDelete(null);
            await load();
            refreshCash();
          }}
        />
      )}
    </div>
  );
}
