import { ComponentProps, useCallback, useEffect, useState } from 'react';
import { api, getToken, hasPermission } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { LicenseHistory } from '../components/LicenseHistory';
import { LICENSE_IMAGE_MAX, LicenseImages } from '../components/LicenseImages';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { Badge, Button, Card, Empty, Input, PageHeader, Select, Textarea } from '../components/ui';
import { fmtDate } from '../util/yangonTime';
import { NavGlyph, type NavIconName } from '../components/NavIcons';
import { useLatestRequest } from '../util/latestRequest';

interface License {
  id: string;
  name: string;
  registrationNo: string | null;
  companyLimited: string | null;
  myanmarName: string | null;
  startDate: string | null;
  dueDate: string | null;
  email: string | null;
  emailPassword?: string | null;
  tradenetPassword?: string | null;
  status: string;
  note: string | null;
  updatedAt: string;
  _count?: { images: number };
}

interface FormState {
  id?: string;
  name: string;
  registrationNo: string;
  companyLimited: string;
  myanmarName: string;
  startDate: string;
  dueDate: string;
  email: string;
  emailPassword: string;
  tradenetPassword: string;
  note: string;
}

const EMPTY_FORM: FormState = {
  name: '',
  registrationNo: '',
  companyLimited: '',
  myanmarName: '',
  startDate: '',
  dueDate: '',
  email: '',
  emailPassword: '',
  tradenetPassword: '',
  note: '',
};

/** Rows per page — the register runs into hundreds over the years. */
const PAGE_SIZE = 20;

interface LicensePage {
  rows: License[];
  total: number;
  page: number;
  pageSize: number;
}

const FILTERS = [
  { value: 'all', label: 'All licenses' },
  { value: 'soon', label: 'Due within 60 days' },
  { value: 'expired', label: 'Expired' },
  { value: 'none', label: 'No due date' },
];

/** `input type="date"` value — the API sends a date-only ISO string. */
const dayValue = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : '');

/** Days until the due date (negative = already expired). */
function daysLeft(due: string | null, today: string): number | null {
  if (!due) return null;
  const dueMs = Date.parse(`${due.slice(0, 10)}T00:00:00Z`);
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(dueMs) || Number.isNaN(todayMs)) return null;
  return Math.round((dueMs - todayMs) / 86_400_000);
}

type BadgeColor = 'green' | 'red' | 'gray' | 'blue' | 'yellow' | 'orange' | 'teal';

/** One colour scale for every due-date pill (table and phone cards). */
function dueColor(days: number | null): BadgeColor {
  if (days === null) return 'gray';
  if (days < 0) return 'red';
  return days <= 60 ? 'orange' : days <= 180 ? 'yellow' : 'green';
}

function dueLabel(days: number | null): string {
  if (days === null) return 'No due date';
  if (days < 0) return `Expired ${Math.abs(days)} d ago`;
  return days === 0 ? 'Expires today' : `${days} d left`;
}

const DETAIL_TABS: { id: 'details' | 'files' | 'history'; label: string; icon: NavIconName }[] = [
  { id: 'details', label: 'Details', icon: 'idCard' },
  { id: 'files', label: 'Pictures & PDFs', icon: 'folder' },
  { id: 'history', label: 'Renewal history', icon: 'history' },
];

/** Clipboard API needs a secure context; the LAN testing site is plain http. */
async function writeClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the legacy path */
    }
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const ok = await writeClipboard(value);
    if (!ok) {
      toast('Could not copy', 'error');
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2500);
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={copied ? `${label} copied` : `Copy ${label}`}
      title={copied ? 'Copied' : `Copy ${label}`}
      className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
        copied
          ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
          : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300 hover:bg-gray-50'
      }`}
    >
      <NavGlyph name={copied ? 'check' : 'clipboard'} className="h-3.5 w-3.5" />
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function DueBadge({ due, today }: { due: string | null; today: string }) {
  const days = daysLeft(due, today);
  if (!due || days === null) return <span className="text-xs text-gray-400">No due date</span>;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-gray-800">{fmtDate(due)}</span>
      <Badge color={dueColor(days)}>{dueLabel(days)}</Badge>
    </div>
  );
}

export default function Licenses() {
  const canManage = hasPermission('licenses.manage');
  const [rows, setRows] = useState<License[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');
  const [form, setForm] = useState<FormState | null>(null);
  const [detail, setDetail] = useState<License | null>(null);
  const [deleting, setDeleting] = useState<License | null>(null);
  const [modalError, setModalError] = useState('');
  const [showSecrets, setShowSecrets] = useState(false);
  const [detailTab, setDetailTab] = useState<'details' | 'files' | 'history'>('details');
  // Yangon calendar day — expiry badges must not flip at the browser's midnight.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Yangon' });
  const loadLatest = useLatestRequest();
  const detailLatest = useLatestRequest();

  const load = useCallback(() => {
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (q.trim()) params.set('q', q.trim());
    if (filter !== 'all') params.set('filter', filter);
    const still = loadLatest.begin();
    api<LicensePage>(`/licenses?${params.toString()}`)
      .then((data) => {
        if (!still()) return;
        setRows(data.rows);
        setTotal(data.total);
        setError('');
      })
      .catch((e) => {
        if (!still()) return;
        setError(e instanceof Error ? e.message : 'Could not load licenses');
        setRows([]);
        setTotal(0);
      });
  }, [q, filter, page, loadLatest]);

  // typing in the search box reloads after a short pause, not on every key
  useEffect(() => {
    const timer = setTimeout(load, q ? 250 : 0);
    return () => clearTimeout(timer);
  }, [load, q]);

  // a new search or filter always starts at page 1
  useEffect(() => {
    setPage(1);
  }, [q, filter]);

  const visible = rows ?? [];
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const firstRow = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const lastRow = Math.min(page * PAGE_SIZE, total);

  const openCreate = () => {
    setModalError('');
    setForm({ ...EMPTY_FORM });
  };

  /** Editing starts from the stored row — managers also load the saved logins. */
  const openEdit = async (row: License) => {
    setModalError('');
    setForm({
      id: row.id,
      name: row.name,
      registrationNo: row.registrationNo ?? '',
      companyLimited: row.companyLimited ?? '',
      myanmarName: row.myanmarName ?? '',
      startDate: dayValue(row.startDate),
      dueDate: dayValue(row.dueDate),
      email: row.email ?? '',
      emailPassword: row.emailPassword ?? '',
      tradenetPassword: row.tradenetPassword ?? '',
      note: row.note ?? '',
    });
    if (canManage) {
      try {
        const full = await api<License>(`/licenses/${row.id}`);
        setForm((current) => (current && current.id === row.id
          ? { ...current, emailPassword: full.emailPassword ?? '', tradenetPassword: full.tradenetPassword ?? '' }
          : current));
      } catch {
        /* keep the masked form — saving still updates the other fields */
      }
    }
  };

  const save = async () => {
    if (!form) return;
    if (!form.name.trim()) {
      setModalError('Company name is required');
      return;
    }
    setModalError('');
    const body = {
      name: form.name,
      registrationNo: form.registrationNo,
      companyLimited: form.companyLimited,
      myanmarName: form.myanmarName,
      startDate: form.startDate || null,
      dueDate: form.dueDate || null,
      email: form.email,
      emailPassword: form.emailPassword,
      tradenetPassword: form.tradenetPassword,
      note: form.note,
    };
    try {
      if (form.id) {
        await api(`/licenses/${form.id}`, { method: 'PATCH', body });
        toast('License updated');
        setForm(null);
        load();
      } else {
        // land on the new licence so its pictures can be added straight away
        const created = await api<License>('/licenses', { method: 'POST', body });
        toast('License added');
        setForm(null);
        load();
        void openDetail(created);
      }
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Could not save');
    }
  };

  const remove = async (row: License) => {
    await api(`/licenses/${row.id}`, { method: 'DELETE' });
    toast('License deleted');
    setDeleting(null);
    setDetail(null);
    // deleting the last row of a page falls back to the previous page
    if (rows && rows.length === 1 && page > 1) setPage(page - 1);
    else load();
  };

  /** Renewal planning: the whole register as CSV, due-date order (server). */
  const downloadCsv = async () => {
    try {
      const res = await fetch('/api/licenses/export.csv', {
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
      });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `import-export-licenses-${today}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Download failed');
    }
  };

  const openDetail = async (row: License) => {
    setShowSecrets(false);
    setDetailTab('details');
    setDetail(row);
    const still = detailLatest.begin();
    try {
      const full = await api<License>(`/licenses/${row.id}`);
      if (still()) setDetail(full);
    } catch {
      /* the row we already have is enough to show the register fields */
    }
  };

  const field = (key: keyof FormState, label: string, extra: ComponentProps<typeof Input> = {}) => (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-gray-600">{label}</span>
      <Input
        value={String(form?.[key] ?? '')}
        onChange={(e) => setForm((f) => (f ? { ...f, [key]: e.target.value } : f))}
        {...extra}
      />
    </label>
  );

  return (
    <div>
      <PageHeader
        title="Import / Export Licenses"
        subtitle="Company licenses, registration dates and the scanned certificate pictures and PDFs"
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" onClick={() => void downloadCsv()}>Download CSV</Button>
            {canManage && <Button onClick={openCreate}>+ Add license</Button>}
          </div>
        }
      />

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <label className="block w-full sm:w-72">
          <span className="mb-1 block text-xs font-medium text-gray-600">Search</span>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Company, registration no. or email" />
        </label>
        <label className="block w-full sm:w-56">
          <span className="mb-1 block text-xs font-medium text-gray-600">Show</span>
          <Select value={filter} onChange={(e) => setFilter(e.target.value)}>
            {FILTERS.map((f) => (
              <option key={f.value} value={f.value}>{f.label}</option>
            ))}
          </Select>
        </label>
        {rows && <span className="pb-2 text-xs text-gray-500">{total} license{total === 1 ? '' : 's'}</span>}
      </div>

      {error && <p className="mb-3 text-sm text-red-600">{error}</p>}

      {rows === null ? (
        <Empty label="Loading licenses…" />
      ) : visible.length === 0 ? (
        <Empty label={total === 0 ? 'No license yet — use “+ Add license”' : 'No license on this page'} />
      ) : (
        <>
          {/* Phones: six columns never fit 349px — one card per licence. */}
          <ul className="space-y-2 sm:hidden">
            {visible.map((row) => {
              const days = daysLeft(row.dueDate, today);
              return (
                <li key={row.id} className="rounded-xl border border-gray-200 bg-white p-3 shadow-card">
                  <div className="flex items-start justify-between gap-2">
                    <button type="button" onClick={() => void openDetail(row)} className="min-w-0 text-left">
                      <span className="block truncate font-medium text-gray-800">{row.name}</span>
                      <span className="block truncate text-xs text-gray-500">
                        {row.registrationNo || 'No registration no.'}
                        {row.myanmarName ? ` · ${row.myanmarName}` : ''}
                      </span>
                    </button>
                    <Badge color={dueColor(days)}>{days === null ? 'No due' : days < 0 ? `${-days} d ago` : `${days} d`}</Badge>
                  </div>
                  <div className="mt-2 flex items-center justify-between text-xs text-gray-500">
                    <span>Due {fmtDate(row.dueDate)}</span>
                    <button type="button" onClick={() => void openDetail(row)} className="hover:underline">
                      <NavGlyph name="folder" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {row._count?.images ?? 0}/{LICENSE_IMAGE_MAX}
                    </button>
                  </div>
                  {canManage && (
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={() => void openEdit(row)}
                        className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleting(row)}
                        className="rounded-lg border border-red-300 bg-red-50 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100"
                      >
                        Delete
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {/* Tablet + desktop: registration and start date return at lg, where
              there is finally room for all six columns. */}
          <div className="hidden sm:block">
            <Card>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200 bg-gray-50/70 text-left text-xs uppercase tracking-wider text-gray-500">
                    <th className="px-3 py-2.5 pl-4 font-semibold">Company</th>
                    <th className="hidden px-3 py-2.5 font-semibold lg:table-cell">Registration No.</th>
                    <th className="hidden px-3 py-2.5 font-semibold lg:table-cell">Start</th>
                    <th className="px-3 py-2.5 font-semibold">Due</th>
                    <th className="px-3 py-2.5 text-center font-semibold">Pics</th>
                    <th className="px-3 py-2.5 pr-4 text-center font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {visible.map((row) => (
                    <tr key={row.id} className="hover:bg-gray-50">
                      <td className="px-3 py-2.5 pl-4">
                        <button type="button" onClick={() => void openDetail(row)} className="text-left font-medium text-gray-800 hover:underline">
                          {row.name}
                        </button>
                        {row.myanmarName && <div className="text-xs text-gray-500">{row.myanmarName}</div>}
                      </td>
                      <td className="hidden px-3 py-2.5 text-gray-700 lg:table-cell">{row.registrationNo || '—'}</td>
                      <td className="hidden px-3 py-2.5 text-gray-600 lg:table-cell">{fmtDate(row.startDate)}</td>
                      <td className="px-3 py-2.5"><DueBadge due={row.dueDate} today={today} /></td>
                      <td className="px-3 py-2.5 text-center">
                        <button
                          type="button"
                          onClick={() => void openDetail(row)}
                          title="Open the license card to add or view its pictures or PDFs"
                          className="text-gray-700 hover:underline"
                        >
                          <NavGlyph name="folder" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {row._count?.images ?? 0}/{LICENSE_IMAGE_MAX}
                        </button>
                      </td>
                      <td className="px-3 py-2.5 pr-4">
                        {canManage ? (
                          <div className="flex justify-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void openEdit(row)}
                              className="rounded-lg border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleting(row)}
                              className="rounded-lg border border-red-300 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-100"
                            >
                              Delete
                            </button>
                          </div>
                        ) : (
                          <span className="block text-center text-gray-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </div>

          {/* Paging — one page at a time, still sorted by due date */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-gray-500">
              {firstRow}–{lastRow} of {total}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40"
              >
                ‹ Prev
              </button>
              <span className="text-xs text-gray-600">Page {page} / {lastPage}</span>
              <button
                type="button"
                onClick={() => setPage((p) => Math.min(lastPage, p + 1))}
                disabled={page >= lastPage}
                className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40"
              >
                Next ›
              </button>
            </div>
          </div>
        </>
      )}

      {/* ---------------- create / edit ---------------- */}
      {form && (
        <Modal
          title={form.id ? `Edit license — ${form.name}` : 'Add license'}
          onClose={() => setForm(null)}
          error={modalError}
          wide
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {field('name', 'Company name *', { autoFocus: true })}
            {field('companyLimited', 'Company Limited')}
            {field('myanmarName', 'Myanmar name')}
            {field('registrationNo', 'Registration No.')}
            {field('startDate', 'Start date', { type: 'date' })}
            {field('dueDate', 'Due date', { type: 'date' })}
            {field('email', 'Email address', { type: 'email' })}
            {field('emailPassword', 'E-mail password', { autoComplete: 'new-password' })}
            {field('tradenetPassword', 'TradeNet password', { autoComplete: 'new-password' })}
          </div>
          <label className="mt-3 block">
            <span className="mb-1 block text-xs font-medium text-gray-600">Note</span>
            <Textarea rows={2} value={form.note} onChange={(e) => setForm((f) => (f ? { ...f, note: e.target.value } : f))} />
          </label>
          <p className="mt-3 text-[11px] leading-snug text-gray-500">
            <NavGlyph name="lock" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> The e-mail and TradeNet logins are only returned to users who may edit this register. Pictures and PDFs are added from
            the license card (up to {LICENSE_IMAGE_MAX} files).
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
            <Button onClick={() => void save()}>{form.id ? 'Save changes' : 'Add license'}</Button>
          </div>
        </Modal>
      )}

      {/* ---------------- detail ---------------- */}
      {detail && (
        <Modal title={detail.name} onClose={() => setDetail(null)} wide>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge color={dueColor(daysLeft(detail.dueDate, today))}>{dueLabel(daysLeft(detail.dueDate, today))}</Badge>
              <span className="text-xs text-gray-500">Updated {fmtDate(detail.updatedAt)}</span>
            </div>

            <div role="tablist" aria-label="License sections" className="flex flex-wrap gap-1 border-b border-gray-200">
              {DETAIL_TABS.map((tab) => {
                const active = detailTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setDetailTab(tab.id)}
                    className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                      active ? 'border-gold text-gray-900' : 'border-transparent text-gray-500 hover:border-gray-300 hover:text-gray-700'
                    }`}
                  >
                    <NavGlyph name={tab.icon} className="h-4 w-4" />
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {detailTab === 'details' && (
              <div className="space-y-4">
                <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">Registration No.</dt>
                    <dd className="mt-0.5 flex flex-wrap items-center gap-2">
                      {detail.registrationNo ? (
                        <>
                          <span className="font-mono text-gray-800">{detail.registrationNo}</span>
                          <CopyButton value={detail.registrationNo} label="Registration No." />
                        </>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">Email address</dt>
                    <dd className="mt-0.5 flex flex-wrap items-center gap-2">
                      {detail.email ? (
                        <>
                          <span className="min-w-0 break-all text-gray-800">{detail.email}</span>
                          <CopyButton value={detail.email} label="Email address" />
                        </>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </dd>
                  </div>
                  {[
                    ['Company Limited', detail.companyLimited || '—'],
                    ['Myanmar name', detail.myanmarName || '—'],
                    ['Status', detail.status || '—'],
                    ['Start date', fmtDate(detail.startDate)],
                    ['Due date', fmtDate(detail.dueDate)],
                    ['Updated', fmtDate(detail.updatedAt)],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">{label}</dt>
                      <dd className="text-gray-800">{value}</dd>
                    </div>
                  ))}
                </dl>

                {canManage && (
                  <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-gray-800"><NavGlyph name="lock" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Portal logins</h3>
                      <Button variant="ghost" onClick={() => setShowSecrets((v) => !v)}>
                        {showSecrets ? 'Hide' : 'Show'}
                      </Button>
                    </div>
                    <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                      <div>
                        <dt className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">E-mail password</dt>
                        <dd className="font-mono text-gray-800">{showSecrets ? detail.emailPassword || '—' : '••••••••'}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">TradeNet password</dt>
                        <dd className="font-mono text-gray-800">{showSecrets ? detail.tradenetPassword || '—' : '••••••••'}</dd>
                      </div>
                    </dl>
                  </div>
                )}

                {detail.note && <p className="whitespace-pre-line text-sm text-gray-700">{detail.note}</p>}
              </div>
            )}

            {detailTab === 'files' && (
              <LicenseImages licenseId={detail.id} licenseName={detail.name} canManage={canManage} onChanged={load} />
            )}

            {detailTab === 'history' && <LicenseHistory licenseId={detail.id} heading={false} />}

            <div className="flex justify-end gap-2 border-t border-gray-100 pt-4">
              {canManage && <Button variant="ghost" onClick={() => { const row = detail; setDetail(null); void openEdit(row); }}>Edit</Button>}
              <Button variant="ghost" onClick={() => setDetail(null)}>Close</Button>
            </div>
          </div>
        </Modal>
      )}

      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          description="The license record and its stored files are removed. This cannot be undone."
          confirmLabel="Delete license"
          variant="danger"
          onConfirm={() => remove(deleting)}
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  );
}
