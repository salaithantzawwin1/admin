import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, getToken, hasPermission } from '../api';
import { PageHeader, Card, Button, Input, Select, Table, Empty, Badge } from '../components/ui';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { toast } from '../components/Toast';
import { usePrCurrency } from '../util/pricing';
import { NavGlyph } from '../components/NavIcons';
import { useLatestRequest } from '../util/latestRequest';

interface PaymentRow {
  id: string;
  paymentNumber: string;
  date: string;
  amount: string;
  method: string;
  reference?: string | null;
  note?: string | null;
  /** v2 P1-2 — where the money came from and who handed it over */
  fundingSource?: string | null;
  payerName?: string | null;
  payer?: { username: string; fullName?: string } | null;
  invoice: {
    id: string;
    invoiceNumber: string;
    total: string;
    paidAmount: string;
    paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';
    dueDate?: string | null;
    supplier: { id: string; name: string };
    purchaseOrder?: { poNumber: string } | null;
  };
  createdBy?: { username: string; fullName?: string } | null;
}

interface Payable {
  id: string;
  invoiceNumber: string;
  supplierInvoiceNumber: string;
  supplier: { id: string; name: string };
  purchaseOrder?: { poNumber: string } | null;
  invoiceDate: string;
  dueDate?: string | null;
  total: number;
  paid: number;
  balance: number;
  paymentStatus: string;
  daysOverdue: number;
}

const METHODS = ['BANK_TRANSFER', 'CASH', 'CHEQUE', 'OTHER'];
/** v2 D-2 — petty cash is deliberately absent: that payment only exists as the
 *  product of a linked expense, so the server refuses the label here. */
const SOURCES = ['COMPANY_BANK', 'COMPANY_CASH'];
const SOURCE_LABELS: Record<string, string> = {
  PETTY_CASH: 'Petty cash',
  COMPANY_CASH: 'Company cash',
  COMPANY_BANK: 'Company bank',
};
const PAY_STATUS_COLOR: Record<string, 'gray' | 'yellow' | 'green'> = {
  UNPAID: 'gray',
  PARTIALLY_PAID: 'yellow',
  PAID: 'green',
};

const emptyForm = {
  invoiceId: '', amount: '', date: '', method: 'BANK_TRANSFER',
  fundingSource: 'COMPANY_BANK', payerName: '', reference: '', note: '',
};

/** What POST /payments receives — kept so a duplicate can be re-sent confirmed. */
type PaymentBody = {
  invoiceId: string; amount: number; date?: string; method: string;
  fundingSource: string; payerName?: string; reference?: string; note?: string;
  confirmDuplicate?: true;
};

export default function Payments() {
  const currency = usePrCurrency();
  const canManage = hasPermission('payments.manage');
  // the supplier identity is masked server-side for callers without the
  // procurement view — say so, so the placeholder reads as policy
  const canSeeVendor = hasPermission('procurement.read') || hasPermission('procurement.manage');
  const [items, setItems] = useState<PaymentRow[]>([]);
  const [payables, setPayables] = useState<Payable[]>([]);
  const [payableTotals, setPayableTotals] = useState({ total: 0, paid: 0, balance: 0 });
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<typeof emptyForm | null>(null);
  const [formError, setFormError] = useState('');
  const [formBusy, setFormBusy] = useState(false);
  const [toDelete, setToDelete] = useState<PaymentRow | null>(null);
  // BR-15: a payment identical to an existing one is confirmed, never assumed
  const [duplicate, setDuplicate] = useState<PaymentBody | null>(null);

  const loadLatest = useLatestRequest();

  const load = useCallback(async () => {
    const still = loadLatest.begin();
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const [reg, out] = await Promise.all([
        api<{ items: PaymentRow[] }>(`/payments?${params.toString()}`),
        api<{ items: Payable[]; totals: { total: number; paid: number; balance: number } }>(`/payments/payables?${params.toString()}`),
      ]);
      if (!still()) return;
      setItems(reg.items);
      setPayables(out.items);
      setPayableTotals(out.totals);
    } catch (e) {
      if (still()) setError(e instanceof Error ? e.message : 'Failed to load payments');
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => { void load(); }, [load]);

  const submitForm = async () => {
    if (!form) return;
    setFormError('');
    setFormBusy(true);
    const body: PaymentBody = {
      invoiceId: form.invoiceId,
      amount: Number(form.amount),
      date: form.date || undefined,
      method: form.method,
      fundingSource: form.fundingSource,
      payerName: form.payerName || undefined,
      reference: form.reference || undefined,
      note: form.note || undefined,
    };
    try {
      await api('/payments', { method: 'POST', body });
      toast('Payment recorded');
      setForm(null);
      await load();
    } catch (e) {
      // BR-15: an identical entry is not refused — the user is asked once and
      // the same payload is re-sent with confirmDuplicate when they accept it
      const code = e instanceof ApiError ? (e.details as { code?: string } | undefined)?.code : undefined;
      if (code === 'DUPLICATE_PAYMENT') {
        setDuplicate(body);
        return;
      }
      // over-payment and invoice-status rejections belong in this dialog, not in
      // a silent console error behind a closed modal
      setFormError(e instanceof Error ? e.message : 'Could not record the payment');
    } finally {
      setFormBusy(false);
    }
  };

  /** Only reached from the "record it again?" dialog. */
  const confirmDuplicate = async () => {
    if (!duplicate) return;
    await api('/payments', { method: 'POST', body: { ...duplicate, confirmDuplicate: true } });
    toast('Second payment recorded');
    setDuplicate(null);
    setForm(null);
    await load();
  };

  const overdueCount = payables.filter((p) => p.daysOverdue > 0).length;

  const downloadCsv = async () => {
    try {
      const params = new URLSearchParams();
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const res = await fetch(`/api/payments/csv?${params.toString()}`, { headers: { Authorization: `Bearer ${getToken()}` } });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `payments-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    }
  };

  return (
    <div>
      <PageHeader
        title="Payments"
        subtitle={
          canSeeVendor
            ? 'Company cash and bank payments — an invoice flips UNPAID → PARTIALLY_PAID → PAID as its balance is settled. Petty cash is recorded through its expense link instead.'
            : 'Company cash and bank payments (UNPAID → PARTIALLY_PAID → PAID) — supplier identity is hidden on this page'
        }
        actions={
          <>
            <Button variant="ghost" onClick={() => void downloadCsv()}><NavGlyph name="download" className="mr-1 inline-block h-4 w-4 align-[-2px]" />CSV</Button>
            {canManage && (
              <Button onClick={() => { setForm({ ...emptyForm }); setFormError(''); }} disabled={payables.length === 0} title={payables.length === 0 ? 'Nothing outstanding to pay' : undefined}>
                + Record payment
              </Button>
            )}
          </>
        }
      />

      {/* totals */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
        <Card className="p-4">
          <div className="text-xs text-gray-500 uppercase tracking-wide">Paid in range</div>
          <div className="text-xl font-bold text-green-700 mt-1 tabular-nums">
            {items.reduce((s, p) => s + Number(p.amount), 0).toLocaleString()}
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-xs text-gray-500 uppercase tracking-wide">Outstanding balance</div>
          <div className="text-xl font-bold text-gray-900 mt-1 tabular-nums">{payableTotals.balance.toLocaleString()}</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs text-gray-500 uppercase tracking-wide">Overdue invoices</div>
          <div className={`text-xl font-bold mt-1 tabular-nums ${overdueCount > 0 ? 'text-red-600' : 'text-gray-900'}`}>
            {overdueCount}
          </div>
        </Card>
      </div>

      {/* filters */}
      <Card className="p-4 mb-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">From</label>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">To</label>
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
      </Card>

      {error && !form && !toDelete && (
        <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>
      )}

      {/* ---------- payment register ---------- */}
      <h2 className="text-sm font-semibold text-gray-700 mb-2">Payment register</h2>
      <Table head={['CODE', 'DATE', 'INVOICE', 'SUPPLIER', `AMOUNT (${currency})`, 'SOURCE', 'METHOD', 'PAID BY', 'REFERENCE', 'RECORDED BY', 'ACTIONS']}>
        {loading ? (
          <tr><td colSpan={11}><Empty label="Loading…" /></td></tr>
        ) : items.length === 0 ? (
          <tr><td colSpan={11}><Empty label="No payments in this range" /></td></tr>
        ) : items.map((p) => (
          <tr key={p.id} className="hover:bg-gray-50/60">
            <td className="px-4 py-2.5 font-medium text-gray-900">{p.paymentNumber}</td>
            <td className="px-4 py-2.5">{new Date(p.date).toISOString().slice(0, 10)}</td>
            <td className="px-4 py-2.5 font-medium text-gray-900">{p.invoice.invoiceNumber}</td>
            <td className="px-4 py-2.5">{p.invoice.supplier.name}</td>
            <td className="px-4 py-2.5 text-right tabular-nums font-medium text-green-700">
              {Number(p.amount).toLocaleString()}
            </td>
            <td className="px-4 py-2.5">
              {p.fundingSource
                ? <Badge color={p.fundingSource === 'PETTY_CASH' ? 'blue' : 'gray'}>{SOURCE_LABELS[p.fundingSource] ?? p.fundingSource}</Badge>
                : <span className="text-gray-400" title="Recorded before funding sources existed">—</span>}
            </td>
            <td className="px-4 py-2.5">{p.method.replace('_', ' ')}</td>
            <td className="px-4 py-2.5 text-gray-500">{p.payerName || p.payer?.fullName || p.payer?.username || '—'}</td>
            <td className="px-4 py-2.5 text-gray-500">{p.reference ?? '—'}</td>
            <td className="px-4 py-2.5 text-gray-500">{p.createdBy?.fullName || p.createdBy?.username || '—'}</td>
            <td className="px-4 py-2.5 text-center">
              {canManage && <Button variant="danger" onClick={() => setToDelete(p)}>Delete</Button>}
            </td>
          </tr>
        ))}
      </Table>

      {/* ---------- outstanding payables ---------- */}
      <h2 className="text-sm font-semibold text-gray-700 mt-6 mb-2">
        Outstanding invoices (balance &gt; 0 — overdue first)
      </h2>
      <Table head={['INVOICE', 'SUPPLIER', 'PO', 'TOTAL', 'PAID', 'BALANCE', 'DUE DATE', 'STATUS']}>
        {loading ? (
          <tr><td colSpan={8}><Empty label="Loading…" /></td></tr>
        ) : payables.length === 0 ? (
          <tr><td colSpan={8}><Empty label="Nothing outstanding — every approved invoice is settled" /></td></tr>
        ) : payables.map((p) => (
          <tr key={p.id} className="hover:bg-gray-50/60">
            <td className="px-4 py-2.5 font-medium text-gray-900">{p.invoiceNumber}</td>
            <td className="px-4 py-2.5">{p.supplier.name}</td>
            <td className="px-4 py-2.5 text-gray-500">{p.purchaseOrder?.poNumber ?? '—'}</td>
            <td className="px-4 py-2.5 text-right tabular-nums">{p.total.toLocaleString()}</td>
            <td className="px-4 py-2.5 text-right tabular-nums text-green-700">{p.paid.toLocaleString()}</td>
            <td className="px-4 py-2.5 text-right tabular-nums font-medium">{p.balance.toLocaleString()}</td>
            <td className="px-4 py-2.5">
              {p.dueDate ? new Date(p.dueDate).toISOString().slice(0, 10) : '—'}
              {p.daysOverdue > 0 && (
                <span className="ml-2 text-xs font-semibold text-red-600">{p.daysOverdue}d overdue</span>
              )}
            </td>
            <td className="px-4 py-2.5 text-center">
              <Badge color={PAY_STATUS_COLOR[p.paymentStatus] ?? 'gray'}>{p.paymentStatus.replace('_', ' ')}</Badge>
            </td>
          </tr>
        ))}
      </Table>

      {/* record payment */}
      {form && (
        <Modal title="Record payment" onClose={() => { setForm(null); setFormError(''); }} error={formError}>
          <div className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Invoice *</label>
              <Select
                value={form.invoiceId}
                onChange={(e) => {
                  const p = payables.find((x) => x.id === e.target.value);
                  // prefill the amount with the outstanding balance (the common case)
                  setForm({ ...form, invoiceId: e.target.value, amount: p ? String(p.balance) : form.amount });
                }}
              >
                <option value="">— select a payable invoice —</option>
                {payables.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.invoiceNumber} — {p.supplier.name} — balance {p.balance.toLocaleString()}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Amount ({currency}) *</label>
              <Input
                type="number" min={0.01} step="0.01" value={form.amount}
                onChange={(e) => setForm({ ...form, amount: e.target.value })}
                placeholder="Outstanding balance of the selected invoice"
              />
              {(() => {
                const p = payables.find((x) => x.id === form.invoiceId);
                return p && Number(form.amount) > p.balance ? (
                  <p className="text-xs text-orange-600 mt-1">
                    More than the balance due ({p.balance.toLocaleString()} {currency}) — the server rejects an over-payment.
                  </p>
                ) : null;
              })()}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Paid from *</label>
                <Select value={form.fundingSource} onChange={(e) => setForm({ ...form, fundingSource: e.target.value })}>
                  {SOURCES.map((s) => <option key={s} value={s}>{SOURCE_LABELS[s] ?? s}</option>)}
                </Select>
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Method *</label>
                <Select value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value })}>
                  {METHODS.map((m) => <option key={m} value={m}>{m.replace('_', ' ')}</option>)}
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Date</label>
                <Input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">Paid by</label>
                <Input value={form.payerName} onChange={(e) => setForm({ ...form, payerName: e.target.value })} placeholder="Who handed the money over" />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Reference</label>
              <Input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} placeholder="Transaction ref / cheque no." />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Note</label>
              <Input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="Optional remark" />
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => { setForm(null); setFormError(''); }}>Cancel</Button>
            <Button
              disabled={!form.invoiceId || !form.amount || Number(form.amount) <= 0 || formBusy}
              onClick={() => void submitForm()}
            >
              {formBusy ? 'Recording…' : 'Record payment'}
            </Button>
          </div>
        </Modal>
      )}

      {/* BR-15 — the user decided it is a second, separate payment */}
      {duplicate && (
        <ConfirmDialog
          title="Record this payment again?"
          description={`${Number(duplicate.amount).toLocaleString()} ${currency} on this date is already recorded for the same invoice. Confirm only if this is a second, separate payment — otherwise close this and correct the amount or date.`}
          confirmLabel="Yes, record a second payment"
          onClose={() => setDuplicate(null)}
          onConfirm={confirmDuplicate}
        />
      )}

      {/* delete — audited correction flow with a required reason (D-9/BR-14) */}
      {toDelete && (
        <ConfirmDialog
          title={`Delete ${toDelete.paymentNumber}?`}
          description={`A payment is never edited — delete (audited) and re-enter the corrected row. Amount: ${Number(toDelete.amount).toLocaleString()} ${currency} against ${toDelete.invoice.invoiceNumber}.`}
          variant="danger"
          confirmLabel="Delete payment"
          withNote
          noteRequired
          notePlaceholder="Reason for deleting this payment (required — kept in the audit log)"
          onClose={() => setToDelete(null)}
          onConfirm={async (note) => {
            await api(`/payments/${toDelete.id}`, { method: 'DELETE', body: { reason: note } });
            toast('Payment deleted');
            setToDelete(null);
            await load();
          }}
        />
      )}
    </div>
  );
}
