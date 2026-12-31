import { useCallback, useEffect, useState } from 'react';
import { api, getToken } from '../api';
import { Link } from 'react-router-dom';
import { Badge, Button, Card, Empty, Input, PageHeader, SearchPicker, Select } from '../components/ui';
import { Modal } from '../components/Modal';
import { fmtDateTime } from '../util/yangonTime';
import { NavGlyph } from '../components/NavIcons';
import { roleLabel } from '../components/Roles';
import { useLatestRequest } from '../util/latestRequest';

interface AuditRow {
  id: string;
  username?: string | null;
  action: string;
  module: string;
  recordId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  severity: string;
  platform: string;
  createdAt: string;
}

interface AuditDetail extends AuditRow {
  oldValue?: unknown;
  newValue?: unknown;
}

interface FilterOptions {
  users: string[];
  actions: string[];
  modules: string[];
  severities: string[];
}

interface Filters {
  from: string;
  to: string;
  user: string;
  action: string;
  severity: string;
  ip: string;
  q: string;
}

const EMPTY: Filters = { from: '', to: '', user: '', action: '', severity: '', ip: '', q: '' };

/**
 * Actions are stored as stable codes (FERRY_TRIP_CLOSED) so filters and exports
 * never depend on wording. The trail is read by people, so known codes get a
 * plain-language label; anything else falls back to the code in sentence case
 * instead of an opaque ALL_CAPS token. The raw code stays visible underneath.
 */
const ACTION_LABELS: Record<string, string> = {
  FERRY_TRIP_STARTED: 'Ferry trip opened',
  FERRY_START_RECORDED: 'Ferry start reading recorded',
  FERRY_END_RECORDED: 'Ferry return reading recorded',
  FERRY_TRIP_CLOSED: 'Ferry trip closed',
  FERRY_TRIP_CANCELLED: 'Ferry trip cancelled',
  FERRY_TRIP_CORRECTED: 'Ferry trip corrected',
  FERRY_TRIP_CORRECTION_NOTE_FIXED: 'Ferry correction note fixed',
  FERRY_TRIP_AUTO_RELEASED: 'Ferry trip auto-released (missing end reading)',
  FERRY_TRIP_AUTO_RELEASE_COMPLETED: 'Ferry trip completed after auto-release',
  FERRY_AUTO_RELEASE_TIME_UPDATED: 'Ferry auto-release cutoff time updated',
  FERRY_START_STALLED: 'Ferry start stalled',
  DRIVER_NOTED: 'Driver noted the assignment',
  DRIVER_ARRIVED: 'Driver ready — car departed',
  DRIVER_RETURNED: 'Driver back at office',
  DRIVER_ARRIVED_OVERRIDE: 'Driver ready — recorded without the kilo',
  DRIVER_RETURNED_OVERRIDE: 'Driver back at office — recorded without the kilo',
};

const actionLabel = (code: string): string =>
  ACTION_LABELS[code] ??
  code
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
const PAGE_SIZES = [25, 50, 100];

/** Map an audit entry to the page that owns its recordId, so the ID can deep-link. */
function sourcePath(module: string, action: string, recordId?: string | null): string | null {
  if (!recordId) return null;
  const m = (module || '').toUpperCase();
  const a = (action || '').toUpperCase();
  if (m === 'PETTY_CASH' || a.includes('PETTY_CASH') || a.includes('PETTYCASH')) return `/petty-cash`;
  if (m === 'FLEET' && (a.includes('FUEL') || a.includes('REPAIR'))) return a.includes('REPAIR') ? '/spend?tab=repair' : '/spend?tab=fuel';
  if (m === 'FLEET') return '/fleet';
  if (m === 'SPENDING' || m === 'SPEND') return '/spend';
  if (m === 'ASSET' || m === 'ASSETS') return '/asset-register';
  if (m === 'INVOICE' || m === 'INVOICES') return '/invoices';
  if (m === 'PURCHASE' || m === 'PROCUREMENT') return '/procurement';
  if (m === 'USER' || m === 'USERS' || m === 'RBAC') return '/users';
  if (m === 'EMPLOYEE' || m === 'EMPLOYEES') return '/employees';
  if (m === 'DEPARTMENT' || m === 'DEPARTMENTS') return '/departments';
  return null;
}

const platformColor = (p: string): 'blue' | 'green' | 'teal' | 'gray' =>
  p === 'Desktop' ? 'blue' : p === 'Mobile' ? 'green' : p === 'Tablet' ? 'teal' : 'gray';

const severityColor = (s: string): 'red' | 'yellow' | 'gray' =>
  s === 'CRITICAL' ? 'red' : s === 'WARNING' ? 'yellow' : 'gray';

function queryString(f: Filters, page: number, pageSize: number) {
  const p = new URLSearchParams();
  if (f.from) p.set('from', f.from);
  if (f.to) p.set('to', f.to);
  if (f.user) p.set('username', f.user);
  if (f.action) p.set('action', f.action);
  if (f.severity) p.set('severity', f.severity);
  if (f.ip.trim()) p.set('ip', f.ip.trim());
  if (f.q.trim()) p.set('q', f.q.trim());
  p.set('page', String(page));
  p.set('pageSize', String(pageSize));
  return p.toString();
}

/** Field names that are worth spelling out; anything else falls back to a
 *  spaced version of the stored key (brandModel → Brand model). */
const KEY_LABELS: Record<string, string> = {
  employeeNo: 'Employee No',
  fullName: 'Full name',
  docNumber: 'Document',
  km: 'Odometer (km)',
  startOdoKm: 'Start odometer (km)',
  autoReleasedAt: 'Auto-released at',
  cutoffTime: 'Cutoff time',
  elapsedHours: 'Elapsed hours',
  kiloGated: 'Needs the kilo reading',
  photo: 'Photo attached',
  stamped: 'Stage stamped',
  recordedBy: 'Recorded by',
  driverNotedAt: 'Driver noted at',
  driverArrivedAt: 'Driver ready at',
  driverBackAtOfficeAt: 'Driver back at office',
  mustChangePassword: 'Must change password',
  departmentId: 'Department ID',
  branchId: 'Branch ID',
  userId: 'User account ID',
  hiredAt: 'Hired on',
  createdAt: 'Created at',
  updatedAt: 'Updated at',
};

const humanKey = (k: string): string =>
  KEY_LABELS[k] ?? k.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

const isUuid = (v: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(v);
const isIsoDate = (v: string): boolean => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v));

/** One value as a person would write it. */
function FieldValue({ value, field }: { value: unknown; field?: string }) {
  if (value === null || value === undefined || value === '') return <span className="text-gray-400">—</span>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-gray-400">None</span>;
    return <span>{value.map((v) => (field === 'roles' ? roleLabel(String(v)) : String(v))).join(', ')}</span>;
  }
  if (typeof value === 'boolean') return <span>{value ? 'Yes' : 'No'}</span>;
  if (typeof value === 'number') return <span>{value.toLocaleString()}</span>;
  if (typeof value === 'string') {
    if (isIsoDate(value)) return <span>{fmtDateTime(value)}</span>;
    if (isUuid(value)) return <span className="font-mono text-[11px]" title={value}>{value.slice(0, 8)}…</span>;
    return <span className="break-words">{value}</span>;
  }
  return <span className="font-mono text-[11px] break-all">{JSON.stringify(value)}</span>;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The stored payload shown as Field / Before / After instead of raw JSON.
 * When the entry carries only the new record (a recorded event), the "Before"
 * column stays empty; when it carries only the old record (a deletion), the
 * "After" column does. Old keys that the update did not send are not listed:
 * they were not deleted, they were simply not part of the change.
 */
function ChangeList({ oldValue, newValue }: { oldValue: unknown; newValue: unknown }) {
  const before = asRecord(oldValue);
  const after = asRecord(newValue);

  if (!before && !after) {
    return (
      <div className="text-sm text-gray-700">
        {newValue !== null && newValue !== undefined
          ? <FieldValue value={newValue} />
          : <FieldValue value={oldValue} />}
      </div>
    );
  }

  const keys = after && Object.keys(after).length > 0
    ? Object.keys(after)
    : Object.keys(before ?? {});

  if (keys.length === 0) return <div className="text-sm text-gray-400">No values were recorded with this entry.</div>;

  return (
    <div className="overflow-hidden rounded-lg border border-gray-200 bg-white">
      <div className="hidden sm:grid sm:grid-cols-[10rem_1fr_1fr] gap-3 bg-gray-50 px-3 py-1.5 text-[11px] uppercase tracking-wide text-gray-400">
        <span>Field</span><span>Before</span><span>After</span>
      </div>
      {keys.map((k) => {
        const b = before?.[k];
        const a = after?.[k];
        const changed = !sameValue(b, a);
        return (
          <div
            key={k}
            className={`grid grid-cols-1 gap-0.5 px-3 py-2 text-sm sm:grid-cols-[10rem_1fr_1fr] sm:gap-3 sm:items-baseline ${
              changed ? 'border-l-2 border-gold/70' : 'border-l-2 border-transparent'
            }`}
          >
            <div className="font-medium text-gray-700">{humanKey(k)}</div>
            <div className="text-gray-500">
              <span className="mr-1 text-[11px] text-gray-400 sm:hidden">Before:</span>
              <span className={changed ? 'line-through decoration-gray-300' : ''}><FieldValue field={k} value={b} /></span>
            </div>
            <div className={changed ? 'font-medium text-gray-800' : 'text-gray-500'}>
              <span className="mr-1 text-[11px] text-gray-400 sm:hidden">After:</span>
              <FieldValue field={k} value={a} />
            </div>
          </div>
        );
      })}
      <div className="border-t border-gray-100 bg-gray-50/60 px-3 py-1.5 text-[11px] text-gray-400">
        Gold edge = changed · strike-through = previous value
      </div>
    </div>
  );
}

export default function AuditLogs() {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [options, setOptions] = useState<FilterOptions>({ users: [], actions: [], modules: [], severities: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [detail, setDetail] = useState<AuditDetail | null>(null);
  const [detailError, setDetailError] = useState('');
  // The app header is sticky and its height changes between breakpoints, so the
  // filter bar anchors to the measured height instead of a magic number.
  const [stickyTop, setStickyTop] = useState(57);
  useEffect(() => {
    const header = document.querySelector('header');
    if (!header) return;
    const update = () => setStickyTop(Math.round(header.getBoundingClientRect().height));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(header);
    return () => ro.disconnect();
  }, []);

  const loadLatest = useLatestRequest();
  const detailLatest = useLatestRequest();
  const load = useCallback(() => {
    setLoading(true);
    const still = loadLatest.begin();
    api<{ items: AuditRow[]; total: number }>(`/audit-logs?${queryString(applied, page, pageSize)}`)
      .then((r) => {
        if (!still()) return;
        setRows(r.items);
        setTotal(r.total);
        setError('');
      })
      .catch((e) => { if (still()) setError(e instanceof Error ? e.message : 'Failed to load audit logs'); })
      .finally(() => setLoading(false));
  }, [applied, page, pageSize, loadLatest]);

  useEffect(load, [load]);

  useEffect(() => {
    api<FilterOptions>('/audit-logs/filters').then(setOptions).catch(() => {});
  }, []);

  const pages = Math.max(1, Math.ceil(total / pageSize));
  // a filter change can shorten the result set under the current page
  useEffect(() => {
    if (page > pages) setPage(pages);
  }, [page, pages]);

  const apply = (next: Filters) => {
    setDraft(next);
    setApplied(next);
    setPage(1);
    setExpanded(null);
    setDetail(null);
  };

  const applySelect = (patch: Partial<Filters>) => apply({ ...applied, ...patch });

  const toggleDetail = async (row: AuditRow) => {
    if (expanded === row.id) {
      setExpanded(null);
      setDetail(null);
      return;
    }
    setExpanded(row.id);
    setDetail(null);
    setDetailError('');
    const still = detailLatest.begin();
    try {
      const d = await api<AuditDetail>(`/audit-logs/${row.id}`);
      if (still()) setDetail(d);
    } catch (e) {
      if (still()) setDetailError(e instanceof Error ? e.message : 'Failed to load the entry');
    }
  };

  const exportCsv = async () => {
    try {
      const res = await fetch(`/api/audit-logs/export.csv?${queryString(applied, 1, pageSize)}`, {
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
      });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = `audit-logs-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    }
  };

  const activeFilters = Object.values(applied).filter(Boolean).length;
  const colCount = 8;

  return (
    <div>
      <PageHeader
        title="Audit Logs"
        subtitle={`Append-only activity trail · ${total.toLocaleString()} record${total === 1 ? '' : 's'}${activeFilters ? ' matching the filters' : ''}`}
        actions={<Button variant="ghost" onClick={() => void exportCsv()}><NavGlyph name="download" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Export CSV</Button>}
      />

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* ---------- filters ---------- */}
      <Card className="sticky z-20 mb-4 p-4 bg-white/95 backdrop-blur-sm" style={{ top: stickyTop }}>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label htmlFor="audit-from" className="block text-xs text-gray-500 mb-1">From date</label>
            <Input id="audit-from" type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
          </div>
          <div>
            <label htmlFor="audit-to" className="block text-xs text-gray-500 mb-1">To date</label>
            <Input id="audit-to" type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
          </div>
          <div>
            <label htmlFor="audit-user" className="block text-xs text-gray-500 mb-1">User</label>
            {/* every user who ever wrote a line is in this list — type to narrow it */}
            <SearchPicker
              id="audit-user"
              items={options.users}
              value={draft.user}
              onChange={(u) => applySelect({ user: u })}
              keyOf={(u) => u}
              label={(u) => u}
              placeholder="All users — type a name"
              notFound="No user matches."
            />
          </div>
          <div>
            <label htmlFor="audit-action" className="block text-xs text-gray-500 mb-1">Action</label>
            <Select id="audit-action" value={draft.action} onChange={(e) => applySelect({ action: e.target.value })}>
              <option value="">All actions</option>
              {options.actions.map((a) => <option key={a} value={a}>{actionLabel(a)}</option>)}
            </Select>
          </div>
          <div>
            <label htmlFor="audit-ip" className="block text-xs text-gray-500 mb-1">IP address</label>
            <Input
              id="audit-ip"
              placeholder="e.g. 192.168.100.50"
              value={draft.ip}
              onChange={(e) => setDraft({ ...draft, ip: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Enter') apply(draft); }}
            />
          </div>
          <div>
            <label htmlFor="audit-severity" className="block text-xs text-gray-500 mb-1">Severity</label>
            <Select id="audit-severity" value={draft.severity} onChange={(e) => applySelect({ severity: e.target.value })}>
              <option value="">All severities</option>
              {options.severities.map((s) => <option key={s} value={s}>{s}</option>)}
            </Select>
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="audit-q" className="block text-xs text-gray-500 mb-1">Search (action, user, module, record, IP, device)</label>
            <Input
              id="audit-q"
              placeholder="Type and press Enter"
              value={draft.q}
              onChange={(e) => setDraft({ ...draft, q: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Enter') apply(draft); }}
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs text-gray-500">
            Dates are read as Yangon days. {activeFilters > 0 && <span className="text-yellow-800">{activeFilters} filter(s) active</span>}
          </div>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => apply(EMPTY)} disabled={activeFilters === 0 && !draft.q && !draft.ip && !draft.from && !draft.to}>
              Reset
            </Button>
            <Button onClick={() => apply(draft)} disabled={loading}>{loading ? 'Searching…' : 'Search'}</Button>
          </div>
        </div>
      </Card>

      <Card>
        <table className="w-full min-w-[900px] text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
              <th className="px-4 py-3 font-medium">Time</th>
              <th className="px-4 py-3 font-medium">User</th>
              <th className="px-4 py-3 font-medium">Action</th>
              <th className="px-4 py-3 font-medium">Module</th>
              <th className="px-4 py-3 font-medium">IP</th>
              <th className="px-4 py-3 font-medium">Platform</th>
              <th className="px-4 py-3 font-medium">Severity</th>
              <th className="px-4 py-3 font-medium text-center">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 && !loading && (
              <tr><td colSpan={colCount}><Empty label={activeFilters ? 'No audit entries match these filters' : 'No activity recorded yet'} /></td></tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className={`hover:bg-gray-50 ${expanded === r.id ? 'bg-yellow-50/40' : ''}`}>
                <td className="px-4 py-2.5 text-gray-500 whitespace-nowrap">{fmtDateTime(r.createdAt)}</td>
                <td className="px-4 py-2.5">{r.username ?? '—'}</td>
                <td className="px-4 py-2.5 font-medium text-gray-800">
                  <span title={r.action}>{actionLabel(r.action)}</span>
                  <div className="text-[10px] font-normal font-mono text-gray-400 truncate max-w-[200px]">
                    {r.action}
                    {r.recordId ? ` · ${r.recordId}` : ''}
                  </div>
                </td>
                <td className="px-4 py-2.5"><Badge>{r.module}</Badge></td>
                <td className="px-4 py-2.5 text-gray-500 font-mono text-xs">{r.ipAddress ?? '—'}</td>
                <td className="px-4 py-2.5"><Badge color={platformColor(r.platform)} title={r.userAgent ?? ''}>{r.platform}</Badge></td>
                <td className="px-4 py-2.5"><Badge color={severityColor(r.severity)}>{r.severity}</Badge></td>
                <td className="px-4 py-2.5 text-center">
                  <button
                    type="button"
                    className="text-xs text-blue-600 hover:underline"
                    aria-expanded={expanded === r.id}
                    onClick={() => void toggleDetail(r)}
                  >
                    View
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {/* Details open in their own dialog: the table is 900px wide, so an expanded
          row was cut off on the right for anything narrower */}
      {expanded && (() => {
        const row = rows.find((x) => x.id === expanded);
        if (!row) return null;
        return (
          <Modal
            title={`Audit entry — ${actionLabel(row.action)}`}
            wide
            onClose={() => { setExpanded(null); setDetail(null); setDetailError(''); }}
          >
            <div className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="rounded-lg border border-gray-200 p-2.5">
                  <div className="text-[11px] uppercase tracking-wide text-gray-400">Who</div>
                  <div className="text-sm font-medium text-gray-800">{row.username ?? 'Unknown user'}</div>
                  <div className="text-xs text-gray-500">
                    {row.platform}{row.ipAddress ? ` · ${row.ipAddress}` : ''}
                  </div>
                </div>
                <div className="rounded-lg border border-gray-200 p-2.5">
                  <div className="text-[11px] uppercase tracking-wide text-gray-400">What</div>
                  <div className="text-sm font-medium text-gray-800">{actionLabel(row.action)}</div>
                  <div className="text-xs text-gray-500">
                    {row.module}{row.recordId ? ` · record ${row.recordId.slice(0, 8)}…` : ''}
                  </div>
                </div>
                <div className="rounded-lg border border-gray-200 p-2.5">
                  <div className="text-[11px] uppercase tracking-wide text-gray-400">When</div>
                  <div className="text-sm font-medium text-gray-800">{fmtDateTime(row.createdAt)}</div>
                  <div className="text-xs text-gray-500">Yangon time</div>
                </div>
              </div>
              {detailError && <div className="text-sm text-red-600">{detailError}</div>}
              {!detail && !detailError && <div className="text-xs text-gray-400">Loading the recorded values…</div>}
              {detail && (
                <>
                  <div>
                    <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Recorded change</div>
                    <ChangeList oldValue={detail.oldValue} newValue={detail.newValue} />
                  </div>
                  <details className="rounded-lg border border-gray-200 px-3 py-2">
                    <summary className="cursor-pointer select-none text-xs text-gray-500">Technical details</summary>
                    <div className="mt-2 grid grid-cols-1 gap-1.5 text-xs text-gray-600 sm:grid-cols-2">
                      <div className="break-all"><span className="text-gray-400">Record ID:</span> {(() => {
                        const sp = sourcePath(detail.module, detail.action, detail.recordId);
                        if (sp && detail.recordId) {
                          return <Link to={sp} className="font-mono text-[11px] text-blue-700 hover:underline" onClick={() => setExpanded(null)}>{detail.recordId}</Link>;
                        }
                        return <span className="font-mono text-[11px]">{detail.recordId ?? '—'}</span>;
                      })()}</div>
                      <div><span className="text-gray-400">IP address:</span> <span className="font-mono">{detail.ipAddress ?? '—'}</span></div>
                      <div><span className="text-gray-400">Platform:</span> {detail.platform}</div>
                      <div className="break-all"><span className="text-gray-400">Action code:</span> <span className="font-mono text-[11px]">{detail.action}</span></div>
                      <div className="break-words sm:col-span-2"><span className="text-gray-400">Device:</span> {detail.userAgent ?? '—'}</div>
                    </div>
                    <pre className="mt-2 max-h-48 overflow-auto rounded-md bg-gray-50 border border-gray-200 p-2 text-[11px] leading-relaxed text-gray-700">
                      {JSON.stringify({ before: detail.oldValue, after: detail.newValue }, null, 2)}
                    </pre>
                  </details>
                </>
              )}
            </div>
          </Modal>
        );
      })()}

      <div className="flex flex-wrap items-center justify-between gap-3 mt-4 text-sm text-gray-500">
        <div className="flex items-center gap-2">
          <span>Page {page} / {pages} · {total.toLocaleString()} record{total === 1 ? '' : 's'}</span>
          <Select
            aria-label="Rows per page"
            className="!w-auto"
            value={String(pageSize)}
            onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
          >
            {PAGE_SIZES.map((n) => <option key={n} value={n}>{n} / page</option>)}
          </Select>
        </div>
        <div className="flex gap-2">
          <button className="px-3 py-1.5 rounded-lg border border-gray-300 disabled:opacity-40" disabled={page <= 1} onClick={() => setPage(1)}>
            ⇤ First
          </button>
          <button className="px-3 py-1.5 rounded-lg border border-gray-300 disabled:opacity-40" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            ← Prev
          </button>
          <button className="px-3 py-1.5 rounded-lg border border-gray-300 disabled:opacity-40" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Next →
          </button>
          <button className="px-3 py-1.5 rounded-lg border border-gray-300 disabled:opacity-40" disabled={page >= pages} onClick={() => setPage(pages)}>
            Last ⇥
          </button>
        </div>
      </div>
    </div>
  );
}
