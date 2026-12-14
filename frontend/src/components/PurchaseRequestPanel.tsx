import { useEffect, useState } from 'react';
import { api } from '../api';
import { Card, Empty } from './ui';
import { pricingPending, prCurrencyLabel } from '../util/pricing';
import { prStageLabel } from '../util/prStage';
import { useLatestRequest } from '../util/latestRequest';

// Purchase Request detail (procurement §5): required date, priority, budget
// code + line items with optional Account/Asset references. Mirrors
// MeetingRoomPanel — fetched per docType from /procurement/requests/:id.

interface PrItem {
  id: string;
  description: string;
  quantity: number;
  unit?: string | null;
  estimatedUnitPrice?: string | null;
  account?: { name: string; code?: string | null } | null;
  asset?: { assetCode: string; name: string } | null;
}

interface PrDetail {
  /** ND-8/D16: derived spec stage name (server prStageOf) */
  stage?: string;
  priority: string;
  requiredDate?: string | null;
  justification?: string | null;
  budgetCode?: string | null;
  items: PrItem[];
}

const fmtMoney = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });

export function PurchaseRequestPanel({ requestId }: { requestId: string }) {
  const [pr, setPr] = useState<PrDetail | null>(null);
  const [status, setStatus] = useState('');
  // D19 (ND-4): the configured currency shown next to the estimated total.
  const [currency, setCurrency] = useState('MMK');
  const [error, setError] = useState('');

  const loadLatest = useLatestRequest();
  useEffect(() => {
    const still = loadLatest.begin();
    api<{ status: string; purchaseRequest: PrDetail | null }>(`/procurement/requests/${requestId}`)
      .then((r) => { if (!still()) return; setStatus(r.status); setPr(r.purchaseRequest); })
      .catch((e) => { if (still()) setError(e.message); });
    return () => { loadLatest.cancel(); };
  }, [requestId, loadLatest]);

  useEffect(() => {
    api<{ currency?: string }>('/procurement/settings')
      .then((st) => setCurrency(prCurrencyLabel(st.currency)))
      .catch(() => undefined);
  }, []);

  if (error) return null; // the page-level error area already reports read failures

  const items = pr?.items ?? [];
  const total = items.reduce((sum, it) => sum + (Number(it.estimatedUnitPrice) || 0) * (Number(it.quantity) || 0), 0);
  const pendingPricing = status === 'DRAFT' && pricingPending(items);

  return (
    <Card className="p-5 mb-5">
      <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase tracking-wide">Purchase Request</h2>

      {!pr ? (
        <Empty label="Loading…" />
      ) : (
        <>
          {pendingPricing && (
            <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <span className="font-semibold">Awaiting Administration pricing.</span> Administration fills the estimates, then this
              request enters approval automatically — no further action is needed from you.
            </div>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm mb-4">
            <div>
              <div className="text-gray-400 text-xs uppercase">Stage</div>
              <div className="mt-1 font-medium">{prStageLabel(pr.stage, status)}</div>
            </div>
            <div>
              <div className="text-gray-400 text-xs uppercase">Priority</div>
              <div className="mt-1 font-medium">{pr.priority === 'URGENT' ? '🔴 Urgent' : 'Normal'}</div>
            </div>
            <div>
              <div className="text-gray-400 text-xs uppercase">Required date</div>
              <div className="mt-1 font-medium">{pr.requiredDate ? new Date(pr.requiredDate).toLocaleDateString() : '—'}</div>
            </div>
            <div>
              <div className="text-gray-400 text-xs uppercase">Budget code</div>
              <div className="mt-1 font-medium">{pr.budgetCode ?? '—'}</div>
            </div>
            <div>
              <div className="text-gray-400 text-xs uppercase">Estimated total</div>
              <div className="mt-1 font-medium">{pendingPricing ? 'Prices pending' : items.length ? `${fmtMoney(total)} ${currency}` : '—'}</div>
            </div>
          </div>

          {pr.justification && <p className="text-sm text-gray-700 whitespace-pre-wrap mb-4">{pr.justification}</p>}

          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                <th className="py-2 font-medium">Item</th>
                <th className="py-2 font-medium text-right">Qty</th>
                <th className="py-2 font-medium text-right">Unit price ({currency})</th>
                <th className="py-2 font-medium text-right">Amount</th>
                <th className="py-2 font-medium">Account</th>
                <th className="py-2 font-medium">Asset</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {items.map((it) => {
                const price = Number(it.estimatedUnitPrice) || 0;
                return (
                  <tr key={it.id}>
                    <td className="py-2">
                      {it.description}
                      {it.unit && <span className="text-gray-400"> · {it.unit}</span>}
                    </td>
                    <td className="py-2 text-right">{it.quantity}</td>
                    <td className="py-2 text-right">
                      {it.estimatedUnitPrice != null ? fmtMoney(price) : <span className="text-amber-700">pending</span>}
                    </td>
                    <td className="py-2 text-right font-medium">{price ? fmtMoney(price * it.quantity) : '—'}</td>
                    <td className="py-2 text-gray-500">
                      {it.account ? (it.account.code ? `${it.account.code} — ${it.account.name}` : it.account.name) : '—'}
                    </td>
                    <td className="py-2 text-gray-500">{it.asset ? `${it.asset.assetCode} · ${it.asset.name}` : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </Card>
  );
}
