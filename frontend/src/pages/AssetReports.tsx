import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api, getToken } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader, Select } from '../components/ui';
import { useLatestRequest } from '../util/latestRequest';
import { usePrCurrency } from '../util/pricing';

// Phase 5 — IT asset reports. Six live views on the asset register, each with
// a CSV export sharing the same filters as the screen.

type Tab = 'list' | 'people' | 'warranty' | 'age' | 'stock' | 'disposed';

const TABS: { key: Tab; label: string; hint: string }[] = [
  { key: 'list', label: 'Asset list', hint: 'By category, status, location and custodian — count + purchase cost' },
  { key: 'people', label: 'Per person', hint: 'Who holds what — grouped by custodian' },
  { key: 'warranty', label: 'Warranty expiry', hint: 'Expiring within the selected window, plus already expired' },
  { key: 'age', label: 'Age & depreciation', hint: 'Age, useful life, due date and straight-line book value' },
  { key: 'stock', label: 'Stock-take', hint: 'LOST assets and assets not physically verified in the period' },
  { key: 'disposed', label: 'Disposed register', hint: 'Disposal date, reason, data wipe date and original cost' },
];

interface Category { id: string; name: string }
interface Location { id: string; name: string }

interface Bucket { key: string; count: number; totalPurchaseCost: number }
interface ListData {
  rows: {
    id: string; assetCode: string; name: string; category: string | null; location: string | null;
    custodian: string | null; status: string; serialNumber: string | null; purchaseDate: string | null;
    purchaseCost: number | null; warrantyUntil: string | null; usefulLifeYears: number | null; lastVerifiedAt: string | null;
  }[];
  summary: { count: number; totalPurchaseCost: number; byStatus: Bucket[]; byCategory: Bucket[]; byLocation: Bucket[] };
}
interface PersonRow {
  custodian: string; count: number; totalPurchaseCost: number;
  assets: { id: string; assetCode: string; name: string; category: string | null; location: string | null; status: string; purchaseCost: number | null }[];
}
interface PeopleData { rows: PersonRow[]; summary: { people: number; assetCount: number; totalPurchaseCost: number } }
interface WarrantyRow {
  id: string; assetCode: string; name: string; category: string | null; location: string | null;
  custodian: string | null; status: string; warrantyUntil: string; daysLeft: number; state: 'EXPIRED' | 'DUE_SOON' | 'UPCOMING';
}
interface WarrantyData { rows: WarrantyRow[]; summary: { windowMonths: number; count: number; expired: number; dueSoon: number; upcoming: number } }
interface AgeRow {
  id: string; assetCode: string; name: string; category: string | null; location: string | null; custodian: string | null;
  status: string; purchaseDate: string | null; purchaseCost: number | null; residualValue: number | null; ageYears: number | null;
  usefulLifeYears: number | null; depreciationMethod: string | null; dueDate: string | null; daysToDue: number | null;
  annualDepreciation: number | null; accumulatedDepreciation: number | null; bookValue: number | null; state: string;
}
interface AgeData {
  rows: AgeRow[];
  summary: { count: number; totalPurchaseCost: number; totalBookValue: number; dueSoon: number; fullyDepreciated: number; noLife: number };
}
interface StockRow {
  id: string; assetCode: string; name: string; category: string | null; location: string | null; custodian: string | null;
  status: string; purchaseCost: number | null; lastVerifiedAt: string | null; verified: boolean; discrepancy: boolean;
  reason: 'LOST' | 'NEVER_VERIFIED' | 'NOT_VERIFIED_RECENTLY' | null;
}
interface StockData { rows: StockRow[]; summary: { periodDays: number; since: string; total: number; verified: number; notVerified: number; lost: number; discrepancy: number } }
interface DisposedRow {
  id: string; assetCode: string; name: string; category: string | null; location: string | null; custodian: string | null;
  serialNumber: string | null; purchaseDate: string | null; purchaseCost: number | null; disposedAt: string;
  disposalNote: string | null; disposalApprovedBy: string | null; disposalMethod: string | null; disposalProceeds: number | null; wipedAt: string | null;
}
interface DisposedData { rows: DisposedRow[]; summary: { count: number; totalPurchaseCost: number; wiped: number } }

const ASSET_STATUS_COLORS: Record<string, 'green' | 'gray' | 'red' | 'blue' | 'yellow' | 'orange' | 'teal'> = {
  ACTIVE: 'green', IN_STORAGE: 'blue', MAINTENANCE: 'orange', LOST: 'red', DISPOSED: 'gray', IN_USE: 'teal',
};

const fmtMoney = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
const fmtDay = (d: string | null | undefined) => (d ? d.slice(0, 10) : '—');

function Tile({ label, value, tone = 'gray' }: { label: string; value: number | string | undefined; tone?: 'gray' | 'green' | 'red' | 'yellow' | 'blue' | 'orange' }) {
  const color = tone === 'green' ? 'text-green-700' : tone === 'red' ? 'text-red-700' : tone === 'yellow' ? 'text-yellow-700'
    : tone === 'orange' ? 'text-orange-700' : tone === 'blue' ? 'text-blue-700' : 'text-gray-800';
  return (
    <div className="bg-white rounded-xl border border-gray-200/80 shadow-card px-4 py-3 min-w-0">
      <div className="text-[11px] sm:text-xs text-gray-400 uppercase tracking-wide leading-tight">{label}</div>
      <div className={`mt-0.5 text-lg sm:text-2xl font-semibold tabular-nums break-words ${color}`}>{value ?? '—'}</div>
    </div>
  );
}

function ReportTable({ head, minWidth, right = [], children }: { head: string[]; minWidth: number; right?: string[]; children: ReactNode }) {
  return (
    <Card>
      <table className="w-full text-sm" style={{ minWidth: `${minWidth}px` }}>
        <thead>
          <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wider bg-gray-50/70">
            {head.map((h) => (
              <th key={h} className={`px-4 py-3 font-semibold whitespace-nowrap first:pl-5 last:pr-5 ${right.includes(h) ? 'text-right' : ''}`}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">{children}</tbody>
      </table>
    </Card>
  );
}

const td = 'px-4 py-2.5 first:pl-5';
const tdRight = 'px-4 py-2.5 text-right tabular-nums whitespace-nowrap';

export default function AssetReports() {
  const currency = usePrCurrency();
  const [tab, setTab] = useState<Tab>('list');
  const [categories, setCategories] = useState<Category[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);

  // asset list filters
  const [q, setQ] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [status, setStatus] = useState('');
  const [locationId, setLocationId] = useState('');
  const [custodian, setCustodian] = useState('');
  // report options
  const [months, setMonths] = useState('3');
  const [days, setDays] = useState('180');

  const [data, setData] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busyCsv, setBusyCsv] = useState(false);
  const loadLatest = useLatestRequest();

  useEffect(() => {
    api<Category[]>('/assets/categories').then(setCategories).catch(() => setCategories([]));
    api<Location[]>('/procurement/asset-locations').then(setLocations).catch(() => setLocations([]));
  }, []);

  const listQs = useCallback(() => {
    const p = new URLSearchParams();
    if (q.trim()) p.set('q', q.trim());
    if (categoryId) p.set('categoryId', categoryId);
    if (status) p.set('status', status);
    if (locationId) p.set('locationId', locationId);
    if (custodian.trim()) p.set('custodian', custodian.trim());
    return p.toString();
  }, [q, categoryId, status, locationId, custodian]);

  const reportPath = useCallback((which: Tab, csv = false) => {
    switch (which) {
      case 'list': { const s = listQs(); return `/reports/assets/list${csv ? '.csv' : ''}${s ? `?${s}` : ''}`; }
      case 'people': return `/reports/assets/per-person${csv ? '.csv' : ''}`;
      case 'warranty': return `/reports/assets/warranty${csv ? '.csv' : ''}?months=${months}`;
      case 'age': return `/reports/assets/age${csv ? '.csv' : ''}`;
      case 'stock': return `/reports/assets/stock-take${csv ? '.csv' : ''}?days=${days}`;
      case 'disposed': return `/reports/assets/disposed${csv ? '.csv' : ''}`;
    }
  }, [listQs, months, days]);

  const load = useCallback(() => {
    const still = loadLatest.begin();
    setLoading(true);
    setError('');
    api(reportPath(tab))
      .then((v) => { if (still()) setData(v); })
      .catch((e) => { if (still()) { setData(null); setError(e instanceof Error ? e.message : 'Could not load the report'); } })
      .finally(() => { if (still()) setLoading(false); });
  }, [loadLatest, reportPath, tab]);

  useEffect(load, [load]);

  const downloadCsv = async () => {
    setBusyCsv(true);
    setError('');
    try {
      const res = await fetch(`/api${reportPath(tab, true)}`, { headers: { Authorization: `Bearer ${getToken()}` } });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const cd = res.headers.get('Content-Disposition') ?? '';
      a.download = /filename="([^"]+)"/.exec(cd)?.[1] ?? `asset-report-${tab}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setBusyCsv(false);
    }
  };

  const currentTab = useMemo(() => TABS.find((t) => t.key === tab) ?? TABS[0], [tab]);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Asset Reports"
        subtitle={currentTab.hint}
        actions={
          <Button variant="ghost" onClick={() => void downloadCsv()} disabled={busyCsv || loading}>
            {busyCsv ? 'Exporting…' : 'Export CSV'}
          </Button>
        }
      />

      {/* report tabs — wrap on narrow screens, never overflow */}
      <div className="flex flex-wrap gap-1.5 border-b border-gray-200 pb-2" role="tablist" aria-label="Asset reports">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            onClick={() => { setTab(t.key); setData(null); }}
            className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
              tab === t.key
                ? 'bg-gold text-gray-900 shadow-sm'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* filters for the asset list */}
      {tab === 'list' && (
        <Card className="p-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search assets…" aria-label="Search code, name, serial or custodian" />
            <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} aria-label="Filter by category">
              <option value="">All categories</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
            <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
              <option value="">All statuses</option>
              {['ACTIVE', 'IN_STORAGE', 'MAINTENANCE', 'IN_USE', 'LOST', 'DISPOSED'].map((s) => <option key={s} value={s}>{s}</option>)}
            </Select>
            <Select value={locationId} onChange={(e) => setLocationId(e.target.value)} aria-label="Filter by location">
              <option value="">All locations</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </Select>
            <Input value={custodian} onChange={(e) => setCustodian(e.target.value)} placeholder="Custodian (exact name)" aria-label="Filter by custodian" />
          </div>
          {(q || categoryId || status || locationId || custodian) && (
            <div className="mt-2 flex justify-end">
              <Button variant="ghost" className="!px-3 !py-1 !text-xs" onClick={() => { setQ(''); setCategoryId(''); setStatus(''); setLocationId(''); setCustodian(''); }}>
                Clear filters
              </Button>
            </div>
          )}
        </Card>
      )}

      {/* report-specific options */}
      {tab === 'warranty' && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor="warranty-months" className="text-gray-600">Expiring within</label>
          <Select id="warranty-months" value={months} onChange={(e) => setMonths(e.target.value)} className="!w-28">
            <option value="1">1 month</option>
            <option value="3">3 months</option>
            <option value="6">6 months</option>
            <option value="12">12 months</option>
          </Select>
        </div>
      )}
      {tab === 'stock' && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor="stock-days" className="text-gray-600">Not verified in the last</label>
          <Select id="stock-days" value={days} onChange={(e) => setDays(e.target.value)} className="!w-32">
            <option value="90">90 days</option>
            <option value="180">180 days</option>
            <option value="365">365 days</option>
          </Select>
        </div>
      )}

      {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {loading && <Card className="p-6"><Empty label="Loading report…" /></Card>}

      {!loading && data !== null && tab === 'list' && (() => {
        const d = data as ListData;
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Tile label="Assets" value={d.summary.count} tone="blue" />
              <Tile label={`Total purchase cost (${currency})`} value={fmtMoney(d.summary.totalPurchaseCost)} tone="green" />
              <Tile label="Categories" value={d.summary.byCategory.length} />
            </div>
            {(d.summary.byStatus.length > 0 || d.summary.byCategory.length > 0) && (
              <Card className="p-4">
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <div>
                    <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">By status</div>
                    <div className="flex flex-wrap gap-2">
                      {d.summary.byStatus.map((b) => (
                        <span key={b.key} className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-xs text-gray-700">
                          <Badge color={ASSET_STATUS_COLORS[b.key] ?? 'gray'}>{b.key}</Badge>
                          <span className="font-semibold tabular-nums">{b.count}</span>
                          <span className="text-gray-400">· {fmtMoney(b.totalPurchaseCost)}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">By category</div>
                    <div className="flex flex-wrap gap-2">
                      {d.summary.byCategory.map((b) => (
                        <span key={b.key} className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-xs text-gray-700">
                          <span className="font-medium">{b.key}</span>
                          <span className="font-semibold tabular-nums">{b.count}</span>
                          <span className="text-gray-400">· {fmtMoney(b.totalPurchaseCost)}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              </Card>
            )}
            <ReportTable head={['Code', 'Name', 'Category', 'Custodian', 'Location', 'Status', 'Serial', 'Purchased', `Cost (${currency})`]} right={[`Cost (${currency})`]} minWidth={980}>
              {d.rows.length === 0 && <tr><td colSpan={9}><Empty label="No assets match the filters" /></td></tr>}
              {d.rows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50/60">
                  <td className={`${td} font-medium text-gray-900 whitespace-nowrap`}>{r.assetCode}</td>
                  <td className={td}>{r.name}</td>
                  <td className={td}>{r.category ?? '—'}</td>
                  <td className={td}>{r.custodian ?? '—'}</td>
                  <td className={td}>{r.location ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}><Badge color={ASSET_STATUS_COLORS[r.status] ?? 'gray'}>{r.status}</Badge></td>
                  <td className={`${td} font-mono text-xs`}>{r.serialNumber ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}>{fmtDay(r.purchaseDate)}</td>
                  <td className={tdRight}>{fmtMoney(r.purchaseCost)}</td>
                </tr>
              ))}
            </ReportTable>
          </div>
        );
      })()}

      {!loading && data !== null && tab === 'people' && (() => {
        const d = data as PeopleData;
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Tile label="People holding assets" value={d.summary.people} tone="blue" />
              <Tile label="Assets held (not disposed)" value={d.summary.assetCount} tone="green" />
              <Tile label={`Total purchase cost (${currency})`} value={fmtMoney(d.summary.totalPurchaseCost)} tone="green" />
            </div>
            {d.rows.length === 0 && <Card><Empty label="No assets yet" /></Card>}
            {d.rows.map((g) => (
              <Card key={g.custodian}>
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-gray-50/70 border-b border-gray-200">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-semibold text-gray-900 truncate">{g.custodian}</span>
                    <Badge color="blue">{g.count} asset{g.count === 1 ? '' : 's'}</Badge>
                  </div>
                  <span className="text-sm text-gray-600 whitespace-nowrap">
                    Total: <span className="font-semibold tabular-nums">{fmtMoney(g.totalPurchaseCost)}</span> {currency}
                  </span>
                </div>
                <table className="w-full text-sm" style={{ minWidth: '640px' }}>
                  <thead>
                    <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wider">
                      <th className="px-4 py-2 font-semibold first:pl-5">Code</th>
                      <th className="px-4 py-2 font-semibold">Asset</th>
                      <th className="px-4 py-2 font-semibold">Category</th>
                      <th className="px-4 py-2 font-semibold">Location</th>
                      <th className="px-4 py-2 font-semibold">Status</th>
                      <th className="px-4 py-2 font-semibold text-right last:pr-5">Cost ({currency})</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {g.assets.map((a) => (
                      <tr key={a.id} className="hover:bg-gray-50/60">
                        <td className={`${td} font-medium text-gray-900 whitespace-nowrap`}>{a.assetCode}</td>
                        <td className={td}>{a.name}</td>
                        <td className={td}>{a.category ?? '—'}</td>
                        <td className={td}>{a.location ?? '—'}</td>
                        <td className={`${td} whitespace-nowrap`}><Badge color={ASSET_STATUS_COLORS[a.status] ?? 'gray'}>{a.status}</Badge></td>
                        <td className={tdRight}>{fmtMoney(a.purchaseCost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            ))}
          </div>
        );
      })()}

      {!loading && data !== null && tab === 'warranty' && (() => {
        const d = data as WarrantyData;
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Tile label={`In next ${d.summary.windowMonths} month(s)`} value={d.summary.count} tone="blue" />
              <Tile label="Expired" value={d.summary.expired} tone="red" />
              <Tile label="Due within 30 days" value={d.summary.dueSoon} tone="orange" />
              <Tile label="Upcoming" value={d.summary.upcoming} tone="yellow" />
            </div>
            <ReportTable head={['Code', 'Name', 'Category', 'Custodian', 'Location', 'Warranty until', 'Days left', 'State']} minWidth={900}>
              {d.rows.length === 0 && <tr><td colSpan={8}><Empty label={`No warranty expires within ${d.summary.windowMonths} month(s)`} /></td></tr>}
              {d.rows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50/60">
                  <td className={`${td} font-medium text-gray-900 whitespace-nowrap`}>{r.assetCode}</td>
                  <td className={td}>{r.name}</td>
                  <td className={td}>{r.category ?? '—'}</td>
                  <td className={td}>{r.custodian ?? '—'}</td>
                  <td className={td}>{r.location ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}>{fmtDay(r.warrantyUntil)}</td>
                  <td className={`${td} tabular-nums whitespace-nowrap ${r.daysLeft < 0 ? 'text-red-700 font-medium' : ''}`}>{r.daysLeft}</td>
                  <td className={`${td} whitespace-nowrap`}>
                    <Badge color={r.state === 'EXPIRED' ? 'red' : r.state === 'DUE_SOON' ? 'orange' : 'yellow'}>{r.state.replace('_', ' ')}</Badge>
                  </td>
                </tr>
              ))}
            </ReportTable>
          </div>
        );
      })()}

      {!loading && data !== null && tab === 'age' && (() => {
        const d = data as AgeData;
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <Tile label={`Purchase cost (${currency})`} value={fmtMoney(d.summary.totalPurchaseCost)} tone="blue" />
              <Tile label={`Book value (${currency})`} value={fmtMoney(d.summary.totalBookValue)} tone="green" />
              <Tile label="Due / due soon (1 yr)" value={d.summary.dueSoon} tone="orange" />
              <Tile label="Fully depreciated" value={d.summary.fullyDepreciated} tone="gray" />
            </div>
            <p className="text-xs text-gray-400">
              Straight-line depreciation: (purchase cost − residual value) ÷ useful life × age, capped at residual value. Assets without a purchase date or useful life show “—”.
            </p>
            <ReportTable head={['Code', 'Name', 'Category', 'Purchased', 'Age (yrs)', `Cost (${currency})`, `Residual (${currency})`, 'Life (yrs)', 'Disposal due', `Annual (${currency})`, `Accum. (${currency})`, `Book value (${currency})`, 'State']} right={['Age (yrs)', `Cost (${currency})`, `Residual (${currency})`, 'Life (yrs)', `Annual (${currency})`, `Accum. (${currency})`, `Book value (${currency})`]} minWidth={1340}>
              {d.rows.length === 0 && <tr><td colSpan={13}><Empty label="No assets yet" /></td></tr>}
              {d.rows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50/60">
                  <td className={`${td} font-medium text-gray-900 whitespace-nowrap`}>{r.assetCode}</td>
                  <td className={td}>{r.name}</td>
                  <td className={td}>{r.category ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}>{fmtDay(r.purchaseDate)}</td>
                  <td className={tdRight}>{r.ageYears ?? '—'}</td>
                  <td className={tdRight}>{fmtMoney(r.purchaseCost)}</td>
                  <td className={tdRight}>{fmtMoney(r.residualValue)}</td>
                  <td className={tdRight}>{r.usefulLifeYears ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}>{fmtDay(r.dueDate)}</td>
                  <td className={tdRight}>{fmtMoney(r.annualDepreciation)}</td>
                  <td className={tdRight}>{fmtMoney(r.accumulatedDepreciation)}</td>
                  <td className={`${tdRight} font-semibold`}>{fmtMoney(r.bookValue)}</td>
                  <td className={`${td} whitespace-nowrap`}>
                    <Badge color={r.state === 'DUE' ? 'red' : r.state === 'DUE_SOON' ? 'orange' : r.state === 'NO_LIFE' ? 'gray' : 'green'}>
                      {r.state.replace('_', ' ')}
                    </Badge>
                  </td>
                </tr>
              ))}
            </ReportTable>
          </div>
        );
      })()}

      {!loading && data !== null && tab === 'stock' && (() => {
        const d = data as StockData;
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
              <Tile label="Assets checked" value={d.summary.total} tone="blue" />
              <Tile label="Verified in period" value={d.summary.verified} tone="green" />
              <Tile label="Not verified" value={d.summary.notVerified} tone="yellow" />
              <Tile label="Lost" value={d.summary.lost} tone="red" />
              <Tile label="Discrepancies" value={d.summary.discrepancy} tone="orange" />
            </div>
            <p className="text-xs text-gray-400">
              Period: last {d.summary.periodDays} days (since {fmtDay(d.summary.since)}). Verified + not verified + lost = assets checked. A LOST asset never counts as verified.
            </p>
            <ReportTable head={['Code', 'Name', 'Category', 'Custodian', 'Location', 'Status', 'Reason', 'Last verified']} minWidth={980}>
              {d.rows.length === 0 && <tr><td colSpan={8}><Empty label="No discrepancies — every live asset was verified in the period" /></td></tr>}
              {d.rows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50/60">
                  <td className={`${td} font-medium text-gray-900 whitespace-nowrap`}>{r.assetCode}</td>
                  <td className={td}>{r.name}</td>
                  <td className={td}>{r.category ?? '—'}</td>
                  <td className={td}>{r.custodian ?? '—'}</td>
                  <td className={td}>{r.location ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}><Badge color={ASSET_STATUS_COLORS[r.status] ?? 'gray'}>{r.status}</Badge></td>
                  <td className={`${td} whitespace-nowrap`}>
                    <Badge color={r.reason === 'LOST' ? 'red' : r.reason === 'NEVER_VERIFIED' ? 'orange' : 'yellow'}>
                      {(r.reason ?? '—').replace(/_/g, ' ')}
                    </Badge>
                  </td>
                  <td className={`${td} whitespace-nowrap`}>{fmtDay(r.lastVerifiedAt)}</td>
                </tr>
              ))}
            </ReportTable>
          </div>
        );
      })()}

      {!loading && data !== null && tab === 'disposed' && (() => {
        const d = data as DisposedData;
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Tile label="Disposed assets" value={d.summary.count} tone="gray" />
              <Tile label={`Original cost (${currency})`} value={fmtMoney(d.summary.totalPurchaseCost)} tone="blue" />
              <Tile label="Data wiped (recorded)" value={d.summary.wiped} tone="green" />
            </div>
            <ReportTable head={['Code', 'Name', 'Category', 'Disposed on', 'Method', `Proceeds (${currency})`, 'Reason / note', 'Approved by', 'Wiped on', 'Custodian', 'Location', `Original cost (${currency})`]} right={[`Proceeds (${currency})`, `Original cost (${currency})`]} minWidth={1360}>
              {d.rows.length === 0 && <tr><td colSpan={12}><Empty label="No disposed assets yet" /></td></tr>}
              {d.rows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50/60">
                  <td className={`${td} font-medium text-gray-900 whitespace-nowrap`}>{r.assetCode}</td>
                  <td className={td}>{r.name}</td>
                  <td className={td}>{r.category ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}>{fmtDay(r.disposedAt)}</td>
                  <td className={td}>{r.disposalMethod ?? '—'}</td>
                  <td className={tdRight}>{fmtMoney(r.disposalProceeds)}</td>
                  <td className={`${td} max-w-[260px]`}>{r.disposalNote ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}>{r.disposalApprovedBy ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}>{r.wipedAt ? fmtDay(r.wipedAt) : <span className="text-gray-400">—</span>}</td>
                  <td className={td}>{r.custodian ?? '—'}</td>
                  <td className={td}>{r.location ?? '—'}</td>
                  <td className={tdRight}>{fmtMoney(r.purchaseCost)}</td>
                </tr>
              ))}
            </ReportTable>
          </div>
        );
      })()}
    </div>
  );
}
