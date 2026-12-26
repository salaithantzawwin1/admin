import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { api, hasPermission, getToken } from '../api';
import { PageHeader, Card, Button, Input, Select, Table, Empty, Badge } from '../components/ui';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { AttachmentPanel } from '../components/AttachmentPanel';
import { AssetSetupTab } from '../components/AssetSetupTab';
import { categorySegment } from '../util/assetCode';
import { usePrCurrency } from '../util/pricing';
import { toast } from '../components/Toast';
import { NavGlyph } from '../components/NavIcons';
import { ZoomableImage } from '../components/ZoomableImage';
import { CustodianPicker, type DirectoryUser, type DirectoryDepartment } from '../components/CustodianPicker';
import { useLatestRequest } from '../util/latestRequest';

interface AssetRow {
  id: string;
  assetCode: string;
  name: string;
  brand?: string | null;
  model?: string | null;
  serialNumber?: string | null;
  custodian?: string | null;
  custodianUserId?: string | null;
  departmentId?: string | null;
  department?: { id: string; name: string } | null;
  ownershipType?: string | null;
  disposalDate?: string | null;
  disposalMethod?: string | null;
  disposalProceeds?: number | string | null;
  condition?: string | null;
  invoiceRef?: string | null;
  residualValue?: string | null;
  disposalApprovedBy?: string | null;
  supplierId?: string | null;
  supplier?: { id: string; name: string } | null;
  usefulLifeYears?: number | null;
  depreciationMethod?: string | null;
  purchaseDate?: string | null;
  warrantyUntil?: string | null;
  purchaseCost?: string | null;
  status: 'ACTIVE' | 'IN_STORAGE' | 'MAINTENANCE' | 'DISPOSED' | 'LOST';
  lastVerifiedAt?: string | null;
  disposalNote?: string | null;
  wipedAt?: string | null;
  description?: string | null;
  /** category-specific answers, keyed by the category's spec field keys */
  specs?: Record<string, string> | null;
  category?: { id: string; name: string; specFields?: SpecField[] | null } | null;
  location?: { id: string; name: string } | null;
  /** P9 — live peripherals attached to this asset (count for transfer dialogs) */
  attachedAccessoryCount?: number;
  /** the asset's own picture — the backend never exposes the stored file name */
  photo?: { mimeType?: string | null; size?: number | null; updatedAt?: string | null } | null;
}

/**
 * A register row that came from a goods receipt without the details the office
 * still has to supply: the category (code prefix, spec questions, filters) and
 * the custodian (who is answerable). Shown on the "Needs details" review tab.
 */
interface IncompleteAssetRow extends AssetRow {
  /** generic keys plus `spec:<fieldKey>` for a required specification field */
  missing: string[];
  /** PO the asset was registered from, when it came in on a goods receipt */
  receivedOn?: string | null;
}

/**
 * The answers the given field list still asks for.
 *
 * A field removed in Asset Setup (or a select option that changed) must not ride
 * along as a stale value: the API rejects a select value it does not offer and
 * silently drops keys the category no longer defines, so the form starts from
 * what is actually answerable.
 */
export const pruneSpecs = (
  fields: SpecField[] | null | undefined,
  values: Record<string, string> | null | undefined,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const f of fields ?? []) {
    const v = values?.[f.key];
    if (typeof v !== 'string' || !v.trim()) continue;
    if (f.type === 'select' && !(f.options ?? []).some((o) => o.toLowerCase() === v.trim().toLowerCase())) continue;
    out[f.key] = v;
  }
  return out;
};

/** A specification field a category asks for (a printer's Connection: USB /
 *  Network). Defined per category in the Asset Setup tab. */
interface SpecField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select';
  options?: string[];
  required?: boolean;
}

interface MovementRow {
  id: string;
  type: string;
  note?: string | null;
  createdAt: string;
  fromLocation?: { name: string } | null;
  toLocation?: { name: string } | null;
  fromCustodian?: string | null;
  toCustodian?: string | null;
  createdBy?: { username: string } | null;
}

/** One row of the asset cost ledger (§14.5) — money spent on the asset AFTER
 *  it was bought: a service visit, a spare part, consumables. Decimal fields
 *  arrive as strings from the API. */
interface CostRow {
  id: string;
  date: string;
  kind: string;
  amount: string;
  quantity?: number | null;
  description?: string | null;
  /** MANUAL = typed here (deletable); INVOICE = came from a posted bill */
  sourceType: string;
  account?: { code?: string | null; name: string } | null;
  supplier?: { name: string } | null;
  createdBy?: { username: string } | null;
}

/** Total cost of ownership, computed by the backend from the asset + ledger. */
interface CostSummary {
  purchaseCost: number;
  recordedCost: number;
  totalCost: number;
  entries: number;
}

interface AssetDetail extends AssetRow {
  custodianUser?: { id: string; username: string; fullName: string } | null;
  vehicle?: { id: string; vehicleNo: string; status: string; brandModel?: string | null } | null;
  maintenanceRecords?: { id: string; code: string; status: string }[];
  movements: MovementRow[];
  costs: CostRow[];
  costSummary: CostSummary;
  poItems: { purchaseOrder: { poNumber: string; supplier: { name: string } } }[];
  /** parts fitted INTO this asset (a cartridge in a printer) */
  installedParts: {
    id: string;
    installedAt: string;
    removedAt?: string | null;
    note?: string | null;
    component: { id: string; assetCode: string; name: string; status: string; purchaseCost?: string | null; category?: { name: string } | null };
  }[];
  /** where THIS asset is fitted (the cartridge's side of the link) */
  installedIn: {
    id: string;
    installedAt: string;
    removedAt?: string | null;
    parent: { id: string; assetCode: string; name: string; status: string };
  }[];
  /** peripherals attached TO this asset (monitor/keyboard/mouse on a desktop) */
  attachedAccessories: {
    id: string;
    attachedAt: string;
    detachedAt?: string | null;
    note?: string | null;
    accessory: { id: string; assetCode: string; name: string; status: string; purchaseCost?: string | null; category?: { name: string } | null };
  }[];
  /** where THIS asset is attached (the peripheral's side of the link) */
  accessoryOf: {
    id: string;
    attachedAt: string;
    detachedAt?: string | null;
    parent: { id: string; assetCode: string; name: string; status: string };
  }[];
}

interface ImportResult {
  dryRun: boolean;
  total: number;
  valid: number;
  imported: number;
  failed: number;
  errors: { row: number; column?: string; message: string }[];
  warnings: string[];
}

interface Category { id: string; name: string; specFields?: SpecField[] | null }
interface Location { id: string; name: string }
interface Custodian { id: string; name: string }

const STATUS_COLORS: Record<string, 'green' | 'gray' | 'yellow' | 'red' | 'blue'> = {
  ACTIVE: 'green', IN_STORAGE: 'gray', MAINTENANCE: 'yellow', DISPOSED: 'red', LOST: 'red',
  // set by "fit component": the part is physically inside a machine right now
  IN_USE: 'blue',
};
const vehicleStatusColor = (status: string): 'green' | 'yellow' | 'blue' | 'gray' =>
  status === 'AVAILABLE' ? 'green' : status === 'UNDER_MAINTENANCE' ? 'yellow' : status === 'IN_USE' ? 'blue' : 'gray';

/** Printable asset sticker: the SVG QR encodes this asset's own page on the AMS origin. */
function QrLabel({ assetId, assetCode, name }: { assetId: string; assetCode: string; name: string }) {
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    const token = localStorage.getItem('ams_token');
    setErr('');
    setSvg('');
    fetch(`/api/assets/${assetId}/qr.svg`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`QR request failed (${r.status})`))))
      .then(setSvg)
      .catch((e) => setErr(e instanceof Error ? e.message : 'Failed'));
  }, [assetId]);
  if (err) return <div className="text-sm text-red-600">{err}</div>;
  if (!svg) return <Empty label="Preparing label…" />;
  return (
    <div>
      <div className="qr-print mx-auto w-72 bg-white border border-gray-200 rounded-xl p-4 text-center">
        <div className="flex justify-center" dangerouslySetInnerHTML={{ __html: svg }} />
        <div className="mt-2 font-mono text-sm font-semibold">{assetCode}</div>
        <div className="text-xs text-gray-600 truncate">{name}</div>
        <div className="text-[10px] text-gray-400 mt-1">AMS — scan to open this asset</div>
      </div>
      <div className="flex justify-center mt-3">
        <Button onClick={() => window.print()}><NavGlyph name="fileText" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Print label</Button>
      </div>
      <p className="text-[11px] text-gray-400 mt-2 text-center">
        Scanning opens this asset for anyone already signed in — the label carries no token.
      </p>
    </div>
  );
}

/** Bulk QR sticker sheet — A4 portrait, 3 × 8 stickers per page (24 labels). */
const QR_SHEET_PAGE_SIZE = 24;

function QrLabelBulk({ assets }: { assets: { id: string; assetCode: string; name: string }[] }) {
  const [svgs, setSvgs] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  useEffect(() => {
    let cancelled = false;
    const token = localStorage.getItem('ams_token');
    setErr('');
    setSvgs({});
    (async () => {
      try {
        const out: Record<string, string> = {};
        for (const a of assets) {
          const r = await fetch(`/api/assets/${a.id}/qr.svg`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
          if (!r.ok) throw new Error(`QR request failed (${r.status})`);
          out[a.id] = await r.text();
        }
        if (!cancelled) setSvgs(out);
      } catch (e) {
        if (!cancelled) setErr(e instanceof Error ? e.message : 'Failed');
      }
    })();
    return () => { cancelled = true; };
  }, [assets]);
  if (err) return <div className="text-sm text-red-600">{err}</div>;
  if (Object.keys(svgs).length !== assets.length) return <Empty label="Preparing labels…" />;
  const pages: typeof assets[] = [];
  for (let i = 0; i < assets.length; i += QR_SHEET_PAGE_SIZE) pages.push(assets.slice(i, i + QR_SHEET_PAGE_SIZE));
  const sheet = (
    <div className="qr-sheet">
      {pages.map((page, pi) => (
        <div key={pi} className="qr-page">
          {page.map((a) => (
            <div key={a.id} className="qr-sticker">
              <div className="qr-box" dangerouslySetInnerHTML={{ __html: svgs[a.id] }} />
              <div className="qr-meta">
                <div className="qr-code">{a.assetCode}</div>
                <div className="qr-name">{a.name}</div>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
  return (
    <div>
      {sheet}
      {createPortal(<div className="qr-sheet-print">{sheet}</div>, document.body)}
      <div className="flex justify-center mt-3">
        <Button onClick={() => window.print()}>Print {assets.length} labels</Button>
      </div>
      <p className="text-[11px] text-gray-400 mt-2 text-center">
        A4 portrait, 3 × 8 stickers per page ({QR_SHEET_PAGE_SIZE} labels per page) — {pages.length} {pages.length === 1 ? 'page' : 'pages'}.
        Prints the assets currently shown in the register.
      </p>
    </div>
  );
}

/** Square icon action for the register table. The label stays in `title` and
 *  `aria-label`, so hovering and screen readers still name the action. */
function IconButton({ label, onClick, danger, children }: {
  label: string; onClick: () => void; danger?: boolean; children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className={`inline-flex h-8 w-8 items-center justify-center rounded-md border bg-white transition-colors ${
        danger
          ? 'border-red-200 text-red-600 hover:bg-red-50'
          : 'border-gray-200 text-gray-600 hover:bg-gray-50 hover:text-gray-900'
      }`}
    >
      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8}
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {children}
      </svg>
    </button>
  );
}

const IconEye = () => (<><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></>);
const IconTransfer = () => (<><path d="m16 3 4 4-4 4" /><path d="M20 7H4" /><path d="m8 21-4-4 4-4" /><path d="M4 17h16" /></>);
const IconEdit = () => (<><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /></>);
const IconTrash = () => (<><path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></>);
const IconQr = () => (<>
  <rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" />
  <rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h4v4h-4z" />
  <path d="M21 14h.01" /><path d="M14 21h.01" /><path d="M21 21h.01" />
</>);
const IconPhoto = () => (<><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-4.5-4.5L9 18" /></>);

/**
 * The picture sits behind an authenticated route, so it is fetched as a blob
 * (a plain <img src> cannot send the bearer token) and the object URL is
 * revoked when the element goes away or the photo is replaced.
 */
function usePhotoBlob(assetId: string | undefined, version?: string | null) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let created: string | null = null;
    let cancelled = false;
    setUrl(null);
    if (assetId && version !== null) {
      void (async () => {
        try {
          const res = await fetch(`/api/assets/${assetId}/photo`, {
            headers: { Authorization: `Bearer ${getToken()}` },
          });
          if (!res.ok) return;
          created = URL.createObjectURL(await res.blob());
          if (!cancelled) setUrl(created);
        } catch {
          /* a missing preview never breaks the row or the dialog */
        }
      })();
    }
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [assetId, version]);
  return url;
}

/** Register-table thumbnail; clicking it opens the photo modal. */
function AssetThumb({ row, onOpen }: { row: AssetRow; onOpen: () => void }) {
  const url = usePhotoBlob(row.photo ? row.id : undefined, row.photo?.updatedAt ?? null);
  return (
    <button
      type="button"
      onClick={onOpen}
      title={row.photo ? 'View photo' : 'No photo yet'}
      aria-label={row.photo ? `View ${row.assetCode} photo` : `${row.assetCode} has no photo`}
      className="h-10 w-12 rounded-md border border-gray-200 bg-gray-50 overflow-hidden flex items-center justify-center text-gray-300 hover:border-yellow-500 hover:text-gray-400"
    >
      {url ? <img src={url} alt="" className="h-full w-full object-cover" /> : <IconPhoto />}
    </button>
  );
}

/** Shared pagination bar: range, page numbers (with gaps) and prev/next. */
function Pager({ page, pageCount, total, from, to, onChange }: {
  page: number; pageCount: number; total: number; from: number; to: number;
  onChange: (p: number) => void;
}) {
  if (total === 0) return null;
  const shown = Array.from({ length: pageCount }, (_, i) => i).filter(
    (p) => pageCount <= 7 || p === 0 || p === pageCount - 1 || Math.abs(p - page) <= 1,
  );
  const btn = 'h-7 min-w-7 px-2 rounded-md border text-xs transition-colors';
  let previous = -1;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-3 text-xs text-gray-500">
      <span>Showing {from}–{to} of {total}</span>
      <div className="flex items-center gap-1">
        <button type="button" className={`${btn} border-gray-200 hover:bg-gray-50 disabled:opacity-40`}
          disabled={page === 0} onClick={() => onChange(page - 1)}>Prev</button>
        {shown.map((p) => {
          const gap = p - previous > 1;
          previous = p;
          return (
            <span key={p} className="flex items-center gap-1">
              {gap && <span className="px-1">…</span>}
              <button type="button" onClick={() => onChange(p)}
                aria-current={p === page ? 'page' : undefined}
                className={`${btn} ${p === page
                  ? 'border-yellow-600 bg-yellow-50 text-yellow-800 font-semibold'
                  : 'border-gray-200 hover:bg-gray-50'}`}>
                {p + 1}
              </button>
            </span>
          );
        })}
        <button type="button" className={`${btn} border-gray-200 hover:bg-gray-50 disabled:opacity-40`}
          disabled={page >= pageCount - 1} onClick={() => onChange(page + 1)}>Next</button>
      </div>
    </div>
  );
}

/** Full-size view of one asset photo (the register thumbnail and the detail
 *  dialog's picture both open this). */
function PhotoModalBody({ assetId, version }: { assetId: string; version?: string | null }) {
  const url = usePhotoBlob(assetId, version);
  if (!url) return <Empty label="Loading photo…" />;
  return (
    <ZoomableImage
      src={url}
      alt="Asset photo"
      resetKey={`${assetId}-${version ?? ''}`}
      className="h-[70vh] w-full overflow-hidden rounded-xl bg-slate-950"
      imgClassName="rounded-lg"
    />
  );
}

const REGISTER_PAGE_SIZE = 10;
const DETAIL_PAGE_SIZE = 5;

const emptyForm = {
  name: '', assetCode: '', categoryId: '', brand: '', model: '', serialNumber: '',
  custodian: '', locationId: '', purchaseDate: '', purchaseCost: '', description: '',
  supplierId: '', usefulLifeYears: '', depreciationMethod: '', warrantyUntil: '',
  condition: '', invoiceRef: '', custodianUserId: '', residualValue: '', disposalApprovedBy: '',
  departmentId: '', ownershipType: '', disposalDate: '', disposalMethod: '', disposalProceeds: '',
  status: 'ACTIVE', disposalNote: '', wipedAt: '', specs: {} as Record<string, string>,
};

/** P9 — shared checkbox for moving a parent's attached peripherals along with it. */
function IncludePeripheralsToggle({
  checked, onChange, label, hint,
}: { checked: boolean; onChange: (checked: boolean) => void; label: string; hint: string }) {
  return (
    <label className="flex items-start gap-2 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700">
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>
        {label}
        <span className="block text-xs text-gray-500">{hint}</span>
      </span>
    </label>
  );
}

export default function Assets() {
  const currency = usePrCurrency();
  const canManage = hasPermission('assets.manage');
  const [rows, setRows] = useState<AssetRow[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [custodians, setCustodians] = useState<Custodian[]>([]);
  const [departments, setDepartments] = useState<DirectoryDepartment[]>([]);
  const [suppliers, setSuppliers] = useState<{ id: string; name: string }[]>([]);
  const [supplierSearch, setSupplierSearch] = useState('');
  const [employees, setEmployees] = useState<DirectoryUser[]>([]);
  // tabs (URL-driven, same pattern as Inventory / Meeting Rooms); the setup tab
  // is admin-only, so a stale ?tab=setup URL falls back to the register
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const tab = tabParam === 'setup' && canManage ? 'setup' : tabParam === 'review' && canManage ? 'review' : 'register';
  const setTab = (t: 'register' | 'setup' | 'review') =>
    setSearchParams(t === 'register' ? {} : { tab: t }, { replace: false });
  const [q, setQ] = useState('');
  const [categoryId, setCategoryId] = useState('');
  // one value per specification field of the filtered category (sf_<key>=…)
  const [specFilters, setSpecFilters] = useState<Record<string, string>>({});
  const [locationId, setLocationId] = useState('');
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // modals
  const [form, setForm] = useState<(typeof emptyForm & { id?: string }) | null>(null);
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [savingForm, setSavingForm] = useState(false);
  const [detail, setDetail] = useState<AssetDetail | null>(null);
  const [transfer, setTransfer] = useState<{ id: string; name: string; toLocationId: string; custodian: string; custodianUserId: string; note: string; includeAccessories: boolean; hasAccessories: boolean } | null>(null);
  // §11.1 bulk assign: checkbox selection on the register + its dialog
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkAssign, setBulkAssign] = useState<{ custodian: string; custodianUserId: string; locationId: string; note: string; includeAccessories: boolean; hasAccessories: boolean } | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [toDelete, setToDelete] = useState<AssetRow | null>(null);
  // §14.5 cost ledger: the row queued for removal (new costs are recorded on
  // Spend Entry — see the link in the cost panel)
  const [costToDelete, setCostToDelete] = useState<CostRow | null>(null);
  // asset parts (a cartridge fitted into a printer) + the QR label dialog —
  // held as the asset it belongs to, so a row can print a label without the
  // detail panel being open
  const [qrAsset, setQrAsset] = useState<{ id: string; assetCode: string; name: string } | null>(null);
  const [qrBulkOpen, setQrBulkOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [installPick, setInstallPick] = useState('');
  const [accessoryPick, setAccessoryPick] = useState('');
  // asset photo: an authenticated blob URL (a plain <img src> cannot send the JWT)
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  // the register list is paged; the photo modal shows a picture full size
  const [page, setPage] = useState(0);
  const [photoModal, setPhotoModal] = useState<{ assetId: string; code: string; name: string; version?: string | null } | null>(null);
  // the detail dialog shows one section at a time, each with its own page
  const [detailTab, setDetailTab] = useState<'details' | 'components' | 'peripherals' | 'cost' | 'movement'>('details');
  const [partsPage, setPartsPage] = useState(0);
  const [costPage, setCostPage] = useState(0);
  const [movePage, setMovePage] = useState(0);

  // "Needs details" review: assets created by a goods receipt without a
  // category or custodian, and the values typed for each of them here
  const [reviewRows, setReviewRows] = useState<IncompleteAssetRow[]>([]);
  const [reviewDrafts, setReviewDrafts] = useState<Record<string, { categoryId: string; custodian: string }>>({});
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewSaving, setReviewSaving] = useState<Record<string, boolean>>({});
  const loadLatest = useLatestRequest();
  const detailLatest = useLatestRequest();
  const pickersLatest = useLatestRequest();
  const reviewLatest = useLatestRequest();

  /** Open one asset by id — shared by the list, the QR deep link and the part links. */
  const openAsset = async (id: string) => {
    setError(null);
    const still = detailLatest.begin();
    try {
      const d = await api<AssetDetail>(`/assets/${id}`);
      if (!still()) return;
      setDetail(d);
      setDetailTab('details');
      setPartsPage(0);
      setCostPage(0);
      setMovePage(0);
    } catch (e) {
      if (still()) setError(e instanceof Error ? e.message : 'Failed to open asset');
    }
  };

  // a new filter means a new result set — start again on page 1
  useEffect(() => { setPage(0); setSelected(new Set()); }, [q, categoryId, locationId, status]);
  // a reload can remove rows (delete, bulk move) — drop selected ids that are gone
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const ids = new Set(rows.map((r) => r.id));
      const next = new Set([...prev].filter((id) => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [rows]);

  // Fetch the photo as a blob so the request carries the bearer token; revoke
  // the URL when the dialog closes or the picture is replaced.
  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    setPhotoUrl(null);
    const assetId = detail?.id;
    const hasPhoto = !!detail?.photo;
    if (assetId && hasPhoto) {
      void (async () => {
        try {
          const res = await fetch(`/api/assets/${assetId}/photo`, {
            headers: { Authorization: `Bearer ${getToken()}` },
          });
          if (!res.ok) return;
          url = URL.createObjectURL(await res.blob());
          if (!cancelled) setPhotoUrl(url);
        } catch {
          /* a missing preview never blocks the dialog */
        }
      })();
    }
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [detail?.id, detail?.photo?.updatedAt]);

  const uploadPhoto = async (file: File) => {
    if (!detail) return;
    if (file.size > 5 * 1024 * 1024) {
      setError('Photo too large (max 5 MB)');
      return;
    }
    setError(null);
    setPhotoBusy(true);
    try {
      const body = new FormData();
      body.append('file', file);
      const res = await fetch(`/api/assets/${detail.id}/photo`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
        body,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const msg = Array.isArray(data?.message) ? data.message.join(', ') : data?.message;
        throw new Error(typeof msg === 'string' ? msg : `Upload failed (${res.status})`);
      }
      await openAsset(detail.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to upload the photo');
    } finally {
      setPhotoBusy(false);
    }
  };

  const removePhoto = async () => {
    if (!detail) return;
    setError(null);
    setPhotoBusy(true);
    try {
      await api(`/assets/${detail.id}/photo`, { method: 'DELETE' });
      await openAsset(detail.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to remove the photo');
    } finally {
      setPhotoBusy(false);
    }
  };

  // deep link from the printed label: /asset-register?asset=AST-...
  useEffect(() => {
    const code = searchParams.get('asset');
    if (!code || detail) return;
    const row = rows.find((r) => r.assetCode === code);
    if (row) void openAsset(row.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);

  const installPart = async () => {
    if (!detail || !installPick) return;
    setError(null);
    try {
      setDetail(await api<AssetDetail>(`/assets/${detail.id}/components`, {
        method: 'POST',
        body: { componentAssetId: installPick },
      }));
      setInstallPick('');
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to fit the component');
    }
  };

  const removePart = async (linkId: string, retire: boolean) => {
    if (!detail) return;
    setError(null);
    try {
      setDetail(await api<AssetDetail>(
        `/assets/${detail.id}/components/${linkId}${retire ? '?retire=true' : ''}`,
        { method: 'DELETE' },
      ));
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to remove the component');
    }
  };

  const attachAccessory = async () => {
    if (!detail || !accessoryPick) return;
    setError(null);
    try {
      setDetail(await api<AssetDetail>(`/assets/${detail.id}/accessories`, {
        method: 'POST',
        body: { accessoryAssetId: accessoryPick },
      }));
      setAccessoryPick('');
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to attach the peripheral');
    }
  };

  const detachAccessory = async (linkId: string) => {
    if (!detail) return;
    setError(null);
    try {
      setDetail(await api<AssetDetail>(`/assets/${detail.id}/accessories/${linkId}`, { method: 'DELETE' }));
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to detach the peripheral');
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const still = loadLatest.begin();
    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (categoryId) params.set('categoryId', categoryId);
      if (locationId) params.set('locationId', locationId);
      if (status) params.set('status', status);
      for (const [key, value] of Object.entries(specFilters)) {
        if (value) params.set(`sf_${key}`, value);
      }
      const data = await api<AssetRow[]>(`/assets?${params.toString()}`);
      if (!still()) return;
      setRows(data);
    } catch (e) {
      if (still()) setError(e instanceof Error ? e.message : 'Failed to load assets');
    } finally {
      setLoading(false);
    }
  }, [q, categoryId, locationId, status, specFilters, loadLatest]);

  useEffect(() => { void load(); }, [load]);

  // pickers (once, and again after the Asset Setup tab edits them)
  const loadPickers = useCallback(async () => {
    const still = pickersLatest.begin();
    try {
      const [cats, locs, custs, depts, sups, users] = await Promise.all([
        // /assets/categories carries each category's specification fields, so
        // the form can ask the right questions as soon as one is picked
        api<Category[]>('/assets/categories'),
        api<Location[]>('/procurement/asset-locations'),
        api<Custodian[]>('/assets/custodians'),
        api<DirectoryDepartment[]>('/assets/departments').catch(() => [] as DirectoryDepartment[]),
        api<{ items?: { id: string; name: string }[] } | { id: string; name: string }[]>('/suppliers?pageSize=200').catch(() => [] as { id: string; name: string }[]),
        api<DirectoryUser[]>('/users/directory').catch(() => [] as DirectoryUser[]),
      ]);
      if (!still()) return;
      setCategories(cats);
      setLocations(locs);
      setCustodians(custs);
      setDepartments(depts);
      setSuppliers(Array.isArray(sups) ? sups : (sups.items ?? []));
      setEmployees(users);
    } catch {
      // pickers degrade to empty — the form still works without them
    }
  }, []);

  useEffect(() => { void loadPickers(); }, [loadPickers]);

  const loadReview = useCallback(async () => {
    setReviewLoading(true);
    const still = reviewLatest.begin();
    try {
      const data = await api<IncompleteAssetRow[]>('/assets/incomplete');
      if (!still()) return;
      setReviewRows(data);
      setReviewDrafts(
        Object.fromEntries(data.map((r) => [r.id, { categoryId: r.category?.id ?? '', custodian: r.custodian ?? '' }])),
      );
    } catch (e) {
      if (still()) setError(e instanceof Error ? e.message : 'Failed to load the review list');
    } finally {
      setReviewLoading(false);
    }
  }, []);

  // the tab label carries the backlog count, so it is loaded as soon as the
  // page opens; tab changes refetch too (a new asset created on the register
  // tab must appear the moment the review tab is opened), as does every save
  useEffect(() => { if (canManage) void loadReview(); }, [canManage, tab, loadReview]);

  /** Fill the category/custodian chosen for one row; blanks leave a field alone. */
  const saveReviewRow = async (row: IncompleteAssetRow) => {
    const draft = reviewDrafts[row.id];
    if (!draft) return;
    const categoryId = draft.categoryId || undefined;
    const custodian = draft.custodian.trim() || undefined;
    if (!categoryId && !custodian) {
      setError(`${row.assetCode}: pick a category or type a custodian first`);
      return;
    }
    setError(null);
    setReviewSaving((s) => ({ ...s, [row.id]: true }));
    try {
      await api(`/assets/${row.id}`, {
        method: 'PATCH',
        // only the filled fields are sent: undefined leaves the stored value
        // alone, so the row's other detail (location, serial …) is untouched
        body: { ...(categoryId ? { categoryId } : {}), ...(custodian ? { custodian } : {}) },
      });
      toast(`${row.assetCode} updated`);
      await loadReview();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not update ${row.assetCode}`);
    } finally {
      setReviewSaving((s) => ({ ...s, [row.id]: false }));
    }
  };

  const openDetail = async (id: string) => {
    const still = detailLatest.begin();
    try {
      const d = await api<AssetDetail>(`/assets/${id}`);
      if (still()) setDetail(d);
    } catch (e) {
      if (still()) setError(e instanceof Error ? e.message : 'Failed to load asset');
    }
  };

  const clearFormError = (key: string) =>
    setFormErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });

  const openNewAsset = () => {
    setError(null);
    setFormErrors({});
    setForm({ ...emptyForm });
  };

  const closeForm = () => {
    setForm(null);
    setSupplierSearch('');
    setFormErrors({});
    setError(null);
    setSavingForm(false);
  };

  const submitForm = async () => {
    if (!form || savingForm) return;
    setError(null);
    // Check the required fields here so the missing answer is shown next to
    // the field, without a round trip to the API.
    const nextErrors: Record<string, string> = {};
    if (!form.name.trim()) nextErrors.name = 'Name is required.';
    for (const f of formSpecFields) {
      if (f.required && !String(form.specs[f.key] ?? '').trim()) {
        nextErrors[`spec_${f.key}`] = `${f.label} is required.`;
      }
    }
    setFormErrors(nextErrors);
    const firstError = Object.keys(nextErrors)[0];
    if (firstError) {
      const el = document.getElementById(`asset-field-${firstError}`);
      el?.scrollIntoView({ block: 'center' });
      el?.focus({ preventScroll: true });
      return;
    }
    setSavingForm(true);
    // create: a blank field means "not set" (undefined → backend default).
    // edit:  a blank field means "clear it" (null) — mapping '' to undefined
    // made wiping a custodian/brand/category in the Edit dialog silently keep
    // the old value, because the service reads undefined as "leave unchanged".
    const blank = form.id ? null : undefined;
    const body: Record<string, unknown> = {
      name: form.name,
      assetCode: form.assetCode || undefined,
      categoryId: form.categoryId || blank,
      brand: form.brand || blank,
      model: form.model || blank,
      serialNumber: form.serialNumber || blank,
      custodian: form.custodian || blank,
      departmentId: form.departmentId || blank,
      ownershipType: form.ownershipType || blank,
      disposalDate: form.disposalDate || blank,
      disposalMethod: form.disposalMethod || blank,
      disposalProceeds: form.disposalProceeds === '' ? blank : Number(form.disposalProceeds),
      locationId: form.locationId || blank,
      purchaseDate: form.purchaseDate || blank,
      warrantyUntil: form.warrantyUntil || blank,
      purchaseCost: form.purchaseCost === '' ? blank : Number(form.purchaseCost),
      residualValue: form.residualValue === '' ? blank : Number(form.residualValue),
      condition: form.condition || blank,
      invoiceRef: form.invoiceRef || blank,
      custodianUserId: form.custodianUserId || blank,
      supplierId: form.supplierId || blank,
      usefulLifeYears: form.usefulLifeYears === '' ? blank : Number(form.usefulLifeYears),
      depreciationMethod: form.depreciationMethod || blank,
      description: form.description || blank,
      // specifications: send the filled ones; edit with none left clears them
      specs: (() => {
        const filled = Object.entries(form.specs ?? {}).filter(([, v]) => String(v ?? '').trim());
        return filled.length ? Object.fromEntries(filled) : blank;
      })(),
      // status is editable only on an existing row (create always starts ACTIVE)
      ...(form.id ? { status: form.status, disposalNote: form.disposalNote || blank, disposalApprovedBy: form.disposalApprovedBy || blank, wipedAt: form.wipedAt || blank } : {}),
    };
    try {
      if (form.id) {
        await api(`/assets/${form.id}`, { method: 'PATCH', body });
        toast('Asset updated');
      } else {
        const created = await api<{ assetCode?: string }>('/assets', { method: 'POST', body });
        toast(created?.assetCode ? `${created.assetCode} created` : 'Asset created');
      }
      closeForm();
      await load();
    } catch (e) {
      // keep the dialog open and show WHY — a 409 (duplicate code) or 400 must
      // never look like a silent no-op save
      setError(e instanceof Error ? e.message : 'Failed to save asset');
    } finally {
      setSavingForm(false);
    }
  };

  const submitBulkAssign = async () => {
    if (!bulkAssign || selected.size === 0) return;
    setError(null);
    setBulkBusy(true);
    try {
      await api('/assets/bulk-assign', {
        method: 'POST',
        body: {
          assetIds: [...selected],
          custodian: bulkAssign.custodian || undefined,
          custodianUserId: bulkAssign.custodian ? (bulkAssign.custodianUserId || undefined) : undefined,
          locationId: bulkAssign.locationId || undefined,
          note: bulkAssign.note || undefined,
          includeAccessories: bulkAssign.includeAccessories || undefined,
        },
      });
      setBulkAssign(null);
      setSelected(new Set());
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Bulk assign failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const verifyAsset = async (id: string) => {
    if (verifyBusy) return;
    setError(null);
    setVerifyBusy(true);
    try {
      await api(`/assets/${id}/verify`, { method: 'POST', body: {} });
      await openAsset(id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Verification failed');
    } finally {
      setVerifyBusy(false);
    }
  };

  const submitTransfer = async () => {
    if (!transfer) return;
    setError(null);
    try {
      await api(`/assets/${transfer.id}/transfer`, {
        method: 'POST',
        body: {
          toLocationId: transfer.toLocationId || undefined,
          custodian: transfer.custodian || undefined,
          custodianUserId: transfer.custodian ? (transfer.custodianUserId || undefined) : undefined,
          note: transfer.note || undefined,
          includeAccessories: transfer.includeAccessories || undefined,
        },
      });
      setTransfer(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Transfer failed');
    }
  };

  const removeCostEntry = async (row: CostRow) => {
    if (!detail) return;
    try {
      await api(`/assets/${detail.id}/costs/${row.id}`, { method: 'DELETE' });
      setCostToDelete(null);
      await openDetail(detail.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to remove the cost');
    }
  };

  const runImport = async (dryRun: boolean) => {
    if (!importFile) return;
    setImportError(null);
    setImportBusy(true);
    try {
      const body = new FormData();
      body.append('file', importFile);
      const res = await fetch(`/api/assets/import${dryRun ? '?dryRun=1' : ''}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
        body,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = Array.isArray(data?.message) ? data.message.join(', ') : data?.message;
        throw new Error(typeof msg === 'string' ? msg : `Import failed (${res.status})`);
      }
      setImportResult(data as ImportResult);
      if (!dryRun && data.imported > 0) await load();
    } catch (e) {
      setImportError(e instanceof Error ? e.message : 'Import failed');
    } finally {
      setImportBusy(false);
    }
  };

  const downloadCsv = async () => {
    try {
      const res = await fetch('/api/assets/csv', { headers: { Authorization: `Bearer ${getToken()}` } });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `asset-register-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    }
  };

  const statusBadge = (s: string) => <Badge color={STATUS_COLORS[s] ?? 'gray'}>{s}</Badge>;
  const totalCost = useMemo(
    () => rows.reduce((sum, r) => sum + (r.purchaseCost ? Number(r.purchaseCost) : 0), 0),
    [rows],
  );
  // client-side paging over the filtered list: the API returns the filtered
  // set in one go, so the QR deep link and the CSV export still see every row
  const pageCount = Math.max(1, Math.ceil(rows.length / REGISTER_PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = rows.slice(safePage * REGISTER_PAGE_SIZE, safePage * REGISTER_PAGE_SIZE + REGISTER_PAGE_SIZE);
  const pageEligible = pageRows.filter((a) => a.status !== 'DISPOSED' && a.status !== 'LOST');
  // each detail section is paged on its own, so a long cost ledger never hides
  // the movement history
  const detailParts = detail?.installedParts ?? [];
  const detailAccessories = detail?.attachedAccessories ?? [];
  const detailMaintenance = detail?.maintenanceRecords ?? [];
  const openMaintenance = detailMaintenance.filter((r) => r.status === 'OPEN' || r.status === 'IN_PROGRESS');
  const latestMaintenance = detailMaintenance[0];
  const partsPageCount = Math.max(1, Math.ceil(detailParts.length / DETAIL_PAGE_SIZE));
  const safePartsPage = Math.min(partsPage, partsPageCount - 1);
  const detailCosts = detail?.costs ?? [];
  const costPageCount = Math.max(1, Math.ceil(detailCosts.length / DETAIL_PAGE_SIZE));
  const safeCostPage = Math.min(costPage, costPageCount - 1);
  const detailMovements = detail?.movements ?? [];
  const movePageCount = Math.max(1, Math.ceil(detailMovements.length / DETAIL_PAGE_SIZE));
  const safeMovePage = Math.min(movePage, movePageCount - 1);
  const detailTabDefs: { key: 'details' | 'components' | 'peripherals' | 'cost' | 'movement'; label: string; count: number }[] = detail
    ? [
        { key: 'details', label: 'Details', count: 0 },
        { key: 'components', label: 'Installed components', count: detailParts.filter((p) => !p.removedAt).length },
        { key: 'peripherals', label: 'Attached peripherals', count: detailAccessories.filter((p) => !p.detachedAt).length },
        { key: 'cost', label: 'Cost & spending', count: detailCosts.length },
        { key: 'movement', label: 'Movement history', count: detailMovements.length },
      ]
    : [];
  const tabDefs: { key: 'register' | 'setup' | 'review'; label: string }[] = canManage
    ? [
        { key: 'register', label: 'Asset Register' },
        { key: 'review', label: `Needs details${reviewRows.length ? ` (${reviewRows.length})` : ''}` },
        { key: 'setup', label: 'Asset Setup (New)' },
      ]
    : [{ key: 'register', label: 'Asset Register' }];
  // auto-code segment the backend derives from the chosen category
  // ("IT Equipment" → AST-ITE-…), mirrored here so the dialog can preview it
  const conditionLabel = (c?: string | null) =>
    c ? ({ NEW: 'New', USED: 'Used', REFURBISHED: 'Refurbished', DAMAGED: 'Damaged' }[c] ?? c) : '—';
  const ownershipTypeLabel = (t?: string | null) =>
    t ? ({ OWNED: 'Owned', LEASED: 'Leased', RENTED: 'Rented', DONATED: 'Donated' }[t] ?? t) : '—';
  const disposalMethodLabel = (m?: string | null) =>
    m ? ({ SOLD: 'Sold', SCRAPPED: 'Scrapped', DONATED: 'Donated', RETURNED: 'Returned' }[m] ?? m) : '—';
  const autoSeg = categorySegment(categories.find((c) => c.id === form?.categoryId)?.name);
  // fields the chosen category defines — the questions this asset must answer
  const formSpecFields: SpecField[] = categories.find((c) => c.id === form?.categoryId)?.specFields ?? [];
  // …and the ones the register shows as filterable columns for the chosen filter
  const registerSpecFields: SpecField[] = categories.find((c) => c.id === categoryId)?.specFields ?? [];
  const setSpec = (key: string, value: string) =>
    setForm((f) => (f ? { ...f, specs: { ...f.specs, [key]: value } } : f));

  return (
    <div>
      <PageHeader
        title="Asset Register"
        subtitle={`${rows.length} asset(s) · total purchase cost ${totalCost.toLocaleString()} ${currency}`}
        actions={
          tab === 'register' ? (
            <>
              <Button variant="ghost" onClick={() => void downloadCsv()}><NavGlyph name="download" className="mr-1 inline-block h-4 w-4 align-[-2px]" />CSV</Button>
              {rows.length > 0 && (
                <Button variant="ghost" onClick={() => setQrBulkOpen(true)}>Print labels ({rows.length})</Button>
              )}
              {canManage && (
                <Button variant="ghost" onClick={() => { setImportError(null); setImportResult(null); setImportFile(null); setImportOpen(true); }}>
                  Import CSV
                </Button>
              )}
              {canManage && <Button onClick={openNewAsset}>+ New asset</Button>}
            </>
          ) : null
        }
      />

      {/* Tabs (URL-driven, same pattern as Inventory / Meeting Rooms) */}
      {/* flex-wrap: two tabs must not overflow a narrow viewport (they pushed
          the page into horizontal scroll below ~450px) */}
      <div className="flex flex-wrap gap-1 border-b border-gray-200 mb-4">
        {tabDefs.map((t) => (
          <button
            key={t.key}
            className={`px-4 py-2 text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors ${
              tab === t.key
                ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
                : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
            }`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ============ Tab: Asset Register (everyone) ============ */}
      {tab === 'register' && (
      <>

      {/* filters */}
      <Card className="p-4 mb-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <Input placeholder="Search code / name / serial / custodian" value={q} onChange={(e) => setQ(e.target.value)} />
          <Select
            value={categoryId}
            onChange={(e) => {
              setCategoryId(e.target.value);
              setSpecFilters({}); // the questions change with the category
            }}
          >
            <option value="">All categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <Select value={locationId} onChange={(e) => setLocationId(e.target.value)}>
            <option value="">All locations</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
          <Select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="IN_STORAGE">IN STORAGE</option>
            <option value="MAINTENANCE">MAINTENANCE</option>
            <option value="DISPOSED">DISPOSED</option>
            <option value="LOST">LOST</option>
          </Select>
          {registerSpecFields.map((f) =>
            f.type === 'select' ? (
              <Select
                key={f.key}
                value={specFilters[f.key] ?? ''}
                aria-label={`Filter by ${f.label}`}
                onChange={(e) => setSpecFilters((s) => ({ ...s, [f.key]: e.target.value }))}
              >
                <option value="">All {f.label.toLowerCase()}</option>
                {(f.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
              </Select>
            ) : (
              <Input
                key={f.key}
                value={specFilters[f.key] ?? ''}
                placeholder={`Filter by ${f.label.toLowerCase()}`}
                onChange={(e) => setSpecFilters((s) => ({ ...s, [f.key]: e.target.value }))}
              />
            ),
          )}
        </div>
        {registerSpecFields.length > 0 && (
          <p className="mt-2 text-xs text-gray-400">
            Specifications come from Asset Setup → {categories.find((c) => c.id === categoryId)?.name}.
          </p>
        )}
      </Card>

      {error && !form && !detail && !transfer && !bulkAssign && (
        <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>
      )}

      {canManage && rows.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <label className="inline-flex items-center gap-2 text-sm text-gray-600">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={pageEligible.length > 0 && pageEligible.every((a) => selected.has(a.id))}
              onChange={(e) => setSelected((prev) => {
                const next = new Set(prev);
                for (const a of pageEligible) {
                  if (e.target.checked) next.add(a.id);
                  else next.delete(a.id);
                }
                return next;
              })}
            />
            Select page ({pageEligible.length})
          </label>
          {selected.size > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-gray-500">{selected.size} selected</span>
              <Button onClick={() => {
                setError(null);
                const hasAccessories = rows.some((r) => selected.has(r.id) && (r.attachedAccessoryCount ?? 0) > 0);
                setBulkAssign({ custodian: '', custodianUserId: '', locationId: '', note: '', includeAccessories: false, hasAccessories });
              }}>
                Assign selected ({selected.size})
              </Button>
              <Button variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
            </div>
          )}
        </div>
      )}

      <Table className="asset-register-table" minWidth={(canManage ? 1180 : 980) + registerSpecFields.length * 110} head={[...(canManage ? ['SELECT'] : []), 'PHOTO', 'CODE', 'NAME', 'CATEGORY', ...registerSpecFields.map((f) => f.label.toUpperCase()), 'SERIAL', 'CUSTODIAN', 'LOCATION', 'STATUS', `COST (${currency})`, 'ACTIONS']}>
        {loading ? (
          <tr><td colSpan={(canManage ? 11 : 10) + registerSpecFields.length}><Empty label="Loading…" /></td></tr>
        ) : rows.length === 0 ? (
          <tr><td colSpan={(canManage ? 11 : 10) + registerSpecFields.length}><Empty label="No assets match the filters" /></td></tr>
        ) : pageRows.map((a) => (
          <tr key={a.id} className="hover:bg-gray-50/60">
            {canManage && (
              <td className="px-4 py-2.5 text-center">
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  aria-label={`Select ${a.assetCode}`}
                  disabled={a.status === 'DISPOSED' || a.status === 'LOST'}
                  checked={selected.has(a.id)}
                  onChange={(e) => setSelected((prev) => {
                    const next = new Set(prev);
                    if (e.target.checked) next.add(a.id);
                    else next.delete(a.id);
                    return next;
                  })}
                />
              </td>
            )}
            <td className="px-4 py-2.5">
              <AssetThumb
                row={a}
                onOpen={() => setPhotoModal({ assetId: a.id, code: a.assetCode, name: a.name, version: a.photo?.updatedAt ?? null })}
              />
            </td>
            <td className="px-4 py-2.5 font-medium text-gray-900 whitespace-nowrap">{a.assetCode}</td>
            <td className="px-4 py-2.5 min-w-[140px]">{a.name}</td>
            <td className="px-4 py-2.5">{a.category?.name ?? '—'}</td>
            {registerSpecFields.map((f) => (
              <td key={f.key} className="px-4 py-2.5 text-xs text-gray-600">
                {a.specs?.[f.key] || <span className="text-gray-300">—</span>}
              </td>
            ))}
            <td className="px-4 py-2.5 font-mono text-xs">{a.serialNumber ?? '—'}</td>
            <td className="px-4 py-2.5">{a.custodian ?? '—'}</td>
            <td className="px-4 py-2.5">{a.location?.name ?? '—'}</td>
            <td className="px-4 py-2.5 text-center whitespace-nowrap">{statusBadge(a.status)}</td>
            <td className="px-4 py-2.5 text-right tabular-nums whitespace-nowrap">{a.purchaseCost ? Number(a.purchaseCost).toLocaleString() : '—'}</td>
            <td className="px-4 py-2.5 text-center sticky right-0 z-10 bg-white border-l border-gray-200/70">
              <div className="flex flex-nowrap justify-center gap-1">
                <IconButton label="View details" onClick={() => void openDetail(a.id)}><IconEye /></IconButton>
                <IconButton label="Print QR label" onClick={() => setQrAsset({ id: a.id, assetCode: a.assetCode, name: a.name })}>
                  <IconQr />
                </IconButton>
                {canManage && a.status !== 'DISPOSED' && (
                  <IconButton
                    label="Transfer to another location / custodian"
                    onClick={() => setTransfer({ id: a.id, name: a.name, toLocationId: a.location?.id ?? '', custodian: a.custodian ?? '', custodianUserId: a.custodianUserId ?? '', note: '', includeAccessories: false, hasAccessories: (a.attachedAccessoryCount ?? 0) > 0 })}
                  ><IconTransfer /></IconButton>
                )}
                {canManage && a.status === 'DISPOSED' && (
                  <span className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-dashed border-gray-200 text-[10px] text-gray-300" title="A DISPOSED asset cannot be transferred">—</span>
                )}
                {canManage && (
                  <>
                    <IconButton label="Edit asset" onClick={() => { setError(null); setFormErrors({}); setForm({
                      ...emptyForm, id: a.id, name: a.name, assetCode: a.assetCode,
                      categoryId: a.category?.id ?? '', brand: a.brand ?? '', model: a.model ?? '',
                      serialNumber: a.serialNumber ?? '', custodian: a.custodian ?? '',
                      locationId: a.location?.id ?? '', status: a.status,
                      purchaseDate: a.purchaseDate ? a.purchaseDate.slice(0, 10) : '',
                      warrantyUntil: a.warrantyUntil ? a.warrantyUntil.slice(0, 10) : '',
                      purchaseCost: a.purchaseCost ?? '', description: a.description ?? '',
                      supplierId: a.supplierId ?? '', usefulLifeYears: a.usefulLifeYears != null ? String(a.usefulLifeYears) : '',
                      depreciationMethod: a.depreciationMethod ?? '',
                      disposalNote: a.disposalNote ?? '', wipedAt: a.wipedAt ? a.wipedAt.slice(0, 10) : '',
                      disposalApprovedBy: a.disposalApprovedBy ?? '',
                      condition: a.condition ?? '', invoiceRef: a.invoiceRef ?? '',
                      custodianUserId: a.custodianUserId ?? '', residualValue: a.residualValue ?? '',
                      departmentId: a.departmentId ?? '', ownershipType: a.ownershipType ?? '',
                      disposalDate: a.disposalDate ? a.disposalDate.slice(0, 10) : '',
                      disposalMethod: a.disposalMethod ?? '', disposalProceeds: a.disposalProceeds != null ? String(a.disposalProceeds) : '',
                      specs: pruneSpecs(a.category?.specFields, a.specs),
                    }); }}><IconEdit /></IconButton>
                    <IconButton label="Delete asset" danger onClick={() => setToDelete(a)}><IconTrash /></IconButton>
                  </>
                )}
              </div>
            </td>
          </tr>
        ))}
      </Table>
      <Pager
        page={safePage}
        pageCount={pageCount}
        total={rows.length}
        from={rows.length ? safePage * REGISTER_PAGE_SIZE + 1 : 0}
        to={Math.min(rows.length, (safePage + 1) * REGISTER_PAGE_SIZE)}
        onChange={setPage}
      />
      {rows.length > REGISTER_PAGE_SIZE && (
        <p className="text-[11px] text-gray-400 mt-1">
          {REGISTER_PAGE_SIZE} assets per page — CSV export and search always cover the whole filtered list.
        </p>
      )}

      </>
      )}

      {/* ============ Tab: Asset Setup (New) — CATEGORY / LOCATION / CUSTODIAN CRUD ============ */}
      {tab === 'setup' && canManage && (
        <AssetSetupTab onChanged={() => void loadPickers()} />
      )}

      {/* ============ Tab: Needs details — GRN-created assets missing category/custodian ============ */}
      {tab === 'review' && canManage && (
        <div className="space-y-4">
          <Card className="p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="text-sm font-medium text-gray-800">Assets still missing their details</div>
                <div className="text-xs text-gray-500 max-w-3xl">
                  A fixed asset is created automatically when a goods receipt accepts a non-stock PO line,
                  and it starts without a category or custodian. Fill them here: the category sets the code
                  prefix, the specification questions and the register filters; the custodian says who is
                  answerable for the item. This list shows assets missing a category, a custodian or a
                  required specification — not assets that only lack accounting details (supplier, useful
                  life or depreciation method).
                </div>
              </div>
              <Button variant="ghost" disabled={reviewLoading} onClick={() => void loadReview()}>
                ↻ Refresh
              </Button>
            </div>
          </Card>

          {reviewLoading && reviewRows.length === 0 ? (
            <Card><Empty label="Loading…" /></Card>
          ) : reviewRows.length === 0 ? (
            <Card><Empty label="Every asset has a category, a custodian and its required specifications" /></Card>
          ) : (
            <Table head={['Asset code', 'Name', 'Received on', 'Category', 'Custodian', '']}>
              {reviewRows.map((r) => {
                const d = reviewDrafts[r.id] ?? { categoryId: r.category?.id ?? '', custodian: r.custodian ?? '' };
                const filled = !!(d.categoryId || d.custodian.trim());
                return (
                  <tr key={r.id} className="align-top hover:bg-gray-50">
                    <td className="px-4 py-3 whitespace-nowrap">
                      <button className="text-blue-600 hover:underline font-medium" onClick={() => void openDetail(r.id)}>
                        {r.assetCode}
                      </button>
                      <div className="text-xs text-gray-400 mt-1">
                        {r.missing.map((m) => {
                          if (m === 'category') return 'no category';
                          if (m === 'custodian') return 'no custodian';
                          if (m.startsWith('spec:')) {
                            const key = m.slice(5);
                            const label = r.category?.specFields?.find((f) => f.key === key)?.label ?? key;
                            return `missing spec: ${label}`;
                          }
                          return m;
                        }).join(' · ')}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      {r.name}
                      {r.serialNumber ? <div className="text-xs text-gray-400">SN {r.serialNumber}</div> : null}
                    </td>
                    <td className="px-4 py-3 text-gray-500 whitespace-nowrap">{r.receivedOn ?? '—'}</td>
                    <td className="px-4 py-3 min-w-[180px]">
                      <Select
                        value={d.categoryId}
                        onChange={(e) => setReviewDrafts((s) => ({ ...s, [r.id]: { ...d, categoryId: e.target.value } }))}
                      >
                        <option value="">— none —</option>
                        {categories.map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </Select>
                    </td>
                    <td className="px-4 py-3 min-w-[200px]">
                      <Input
                        list={`custodians-${r.id}`}
                        placeholder="Search employee or department"
                        value={d.custodian}
                        onChange={(e) => setReviewDrafts((s) => ({ ...s, [r.id]: { ...d, custodian: e.target.value } }))}
                      />
                      <datalist id={`custodians-${r.id}`}>
                        {[...custodians.map((c) => c.name), ...departments.map((d) => d.name), ...employees.map((u) => u.fullName)]
                          .filter((v, i, a) => a.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i)
                          .sort((a, b) => a.localeCompare(b))
                          .map((name) => <option key={name} value={name} />)}
                      </datalist>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <Button
                        disabled={!filled || !!reviewSaving[r.id]}
                        onClick={() => void saveReviewRow(r)}
                      >
                        {reviewSaving[r.id] ? 'Saving…' : 'Save'}
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </Table>
          )}
        </div>
      )}

      {/* create / edit */}
      {form && (
        <Modal
          title={form.id ? 'Edit asset' : 'New asset'}
          onClose={closeForm}
          error={error}
          wide
          footer={
            <div className="flex items-center justify-between gap-3">
              <span className="hidden sm:block text-[11px] text-gray-400">Fields marked * are required</span>
              <div className="flex justify-end gap-2 ml-auto">
                <Button variant="ghost" disabled={savingForm} onClick={closeForm}>Cancel</Button>
                <Button disabled={!form.name.trim() || savingForm} onClick={() => void submitForm()}>
                  {savingForm ? (form.id ? 'Saving…' : 'Creating…') : form.id ? 'Save' : 'Create'}
                </Button>
              </div>
            </div>
          }
        >
          <div className="space-y-4">
            <section>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 mb-2">Basic details</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="asset-field-category" className="block text-xs font-medium text-gray-500 mb-1">Category</label>
                  <Select
                    id="asset-field-category"
                    value={form.categoryId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      // carry over only the answers the newly picked category asks for
                      setFormErrors({});
                      setForm({
                        ...form,
                        categoryId: nextId,
                        specs: pruneSpecs(categories.find((c) => c.id === nextId)?.specFields, form.specs),
                      });
                    }}
                  >
                    <option value="">— none —</option>
                    {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select>
                </div>
                <div>
                  <label htmlFor="asset-field-name" className="block text-xs font-medium text-gray-500 mb-1">Name *</label>
                  <Input
                    id="asset-field-name"
                    value={form.name}
                    error={formErrors.name}
                    onChange={(e) => { setForm({ ...form, name: e.target.value }); clearFormError('name'); }}
                    placeholder="e.g. Dell OptiPlex 7090"
                  />
                </div>
                <div>
                  <label htmlFor="asset-field-code" className="block text-xs font-medium text-gray-500 mb-1">Asset code</label>
                  <Input
                    id="asset-field-code"
                    value={form.assetCode}
                    onChange={(e) => setForm({ ...form, assetCode: e.target.value.toUpperCase() })}
                    placeholder="Leave blank → auto from category"
                    describe={form.assetCode
                      ? 'Custom code must be unique'
                      : `Auto code: ${autoSeg ? `AST-${autoSeg}-YYMM-0001` : 'AST-YYMM-0001'}`}
                  />
                </div>
                <div>
                  <label htmlFor="asset-field-location" className="block text-xs font-medium text-gray-500 mb-1">Location</label>
                  <Select id="asset-field-location" value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value })}>
                    <option value="">— none —</option>
                    {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </Select>
                </div>
                <div>
                  <label htmlFor="asset-field-department" className="block text-xs font-medium text-gray-500 mb-1">Owning department</label>
                  <Select id="asset-field-department" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
                    <option value="">— none —</option>
                    {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </Select>
                </div>
                <div>
                  <label htmlFor="asset-field-custodian" className="block text-xs font-medium text-gray-500 mb-1">Custodian</label>
                  <CustodianPicker
                    id="asset-field-custodian"
                    users={employees}
                    custodians={custodians}
                    departments={departments}
                    value={form.custodian}
                    valueUserId={form.custodianUserId}
                    onChange={(name, userId) => setForm({ ...form, custodian: name, custodianUserId: userId ?? '' })}
                  />
                  <p className="text-[11px] text-gray-400 mt-1">Type to search an AMS employee (name or username), a department, or pick from the custodian list.</p>
                </div>
              </div>
              {!form.categoryId && (
                <p className="text-[11px] text-gray-400 mt-2">Pick a category to show its specification fields (CPU, RAM, size…).</p>
              )}
            </section>

            {/* Category-specific questions (a printer's USB vs Network, a
                desktop's CPU/RAM…). Defined per category in Asset Setup, so the
                form only asks what this kind of asset actually has. */}
            {formSpecFields.length > 0 && (
              <section className="rounded-lg border border-gray-100 bg-gray-50/60 p-3">
                <p className="text-xs font-medium text-gray-600 mb-2">
                  Specifications — {categories.find((c) => c.id === form.categoryId)?.name}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {formSpecFields.map((f) => (
                    <div key={f.key}>
                      <label htmlFor={`asset-field-spec_${f.key}`} className="block text-xs font-medium text-gray-500 mb-1">{f.label}{f.required ? ' *' : ''}</label>
                      {f.type === 'select' ? (
                        <Select
                          id={`asset-field-spec_${f.key}`}
                          value={form.specs[f.key] ?? ''}
                          error={formErrors[`spec_${f.key}`]}
                          onChange={(e) => { setSpec(f.key, e.target.value); clearFormError(`spec_${f.key}`); }}
                        >
                          <option value="">— not set —</option>
                          {(f.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
                        </Select>
                      ) : (
                        <Input
                          id={`asset-field-spec_${f.key}`}
                          type={f.type === 'number' ? 'number' : 'text'}
                          value={form.specs[f.key] ?? ''}
                          error={formErrors[`spec_${f.key}`]}
                          onChange={(e) => { setSpec(f.key, e.target.value); clearFormError(`spec_${f.key}`); }}
                        />
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Status only exists on an existing row (create always starts ACTIVE).
                Previously unreachable from the UI even though the API supports it —
                so the delete dialog's "set DISPOSED instead" advice had no way to be
                followed. Every change is recorded in the movement history. */}
            {form.id && (
              <section>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 mb-2">Status</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="asset-field-status" className="block text-xs font-medium text-gray-500 mb-1">Status</label>
                    <Select id="asset-field-status" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                      <option value="ACTIVE">ACTIVE</option>
                      <option value="IN_STORAGE">IN STORAGE</option>
                      <option value="MAINTENANCE">MAINTENANCE</option>
                      <option value="DISPOSED">DISPOSED</option>
                      <option value="LOST">LOST</option>
                    </Select>
                  </div>
                  <p className="text-[11px] text-gray-400 self-end pb-2 sm:col-span-1">
                    Status changes are logged in the movement history. A DISPOSED asset can only be restored to ACTIVE; LOST can only be marked FOUND (ACTIVE).
                  </p>
                  {form.status === 'DISPOSED' && (
                    <>
                      <div>
                        <label htmlFor="asset-field-disposalDate" className="block text-xs font-medium text-gray-500 mb-1">Disposal date</label>
                        <Input id="asset-field-disposalDate" type="date" value={form.disposalDate} onChange={(e) => setForm({ ...form, disposalDate: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="asset-field-disposalMethod" className="block text-xs font-medium text-gray-500 mb-1">Disposal method</label>
                        <Select id="asset-field-disposalMethod" value={form.disposalMethod} onChange={(e) => setForm({ ...form, disposalMethod: e.target.value })}>
                          <option value="">— not set —</option>
                          <option value="SOLD">Sold</option>
                          <option value="SCRAPPED">Scrapped</option>
                          <option value="DONATED">Donated</option>
                          <option value="RETURNED">Returned</option>
                        </Select>
                      </div>
                      <div>
                        <label htmlFor="asset-field-disposalProceeds" className="block text-xs font-medium text-gray-500 mb-1">Disposal proceeds ({currency})</label>
                        <Input id="asset-field-disposalProceeds" type="number" min={0} value={form.disposalProceeds} onChange={(e) => setForm({ ...form, disposalProceeds: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="asset-field-disposalNote" className="block text-xs font-medium text-gray-500 mb-1">Disposal note *</label>
                        <Input
                          id="asset-field-disposalNote"
                          value={form.disposalNote}
                          onChange={(e) => setForm({ ...form, disposalNote: e.target.value })}
                          placeholder="Reason / approval reference"
                        />
                      </div>
                      <div>
                        <label htmlFor="asset-field-disposalApprovedBy" className="block text-xs font-medium text-gray-500 mb-1">Approved by</label>
                        <Input
                          id="asset-field-disposalApprovedBy"
                          value={form.disposalApprovedBy}
                          onChange={(e) => setForm({ ...form, disposalApprovedBy: e.target.value })}
                          placeholder="Name / role of approver"
                        />
                      </div>
                      <div>
                        <label htmlFor="asset-field-wipedAt" className="block text-xs font-medium text-gray-500 mb-1">Data wiped on</label>
                        <Input id="asset-field-wipedAt" type="date" value={form.wipedAt} onChange={(e) => setForm({ ...form, wipedAt: e.target.value })} />
                        <p className="text-[11px] text-gray-400 mt-1">Required for Desktop, Laptop and Server.</p>
                      </div>
                    </>
                  )}
                </div>
              </section>
            )}

            <section>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 mb-2">Hardware</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="asset-field-brand" className="block text-xs font-medium text-gray-500 mb-1">Brand</label>
                  <Input id="asset-field-brand" value={form.brand} onChange={(e) => setForm({ ...form, brand: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="asset-field-model" className="block text-xs font-medium text-gray-500 mb-1">Model</label>
                  <Input id="asset-field-model" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="asset-field-condition" className="block text-xs font-medium text-gray-500 mb-1">Condition</label>
                  <Select id="asset-field-condition" value={form.condition} onChange={(e) => setForm({ ...form, condition: e.target.value })}>
                    <option value="">— not set —</option>
                    <option value="NEW">New</option>
                    <option value="USED">Used</option>
                    <option value="REFURBISHED">Refurbished</option>
                    <option value="DAMAGED">Damaged</option>
                  </Select>
                </div>
                <div>
                  <label htmlFor="asset-field-ownershipType" className="block text-xs font-medium text-gray-500 mb-1">Ownership type</label>
                  <Select id="asset-field-ownershipType" value={form.ownershipType} onChange={(e) => setForm({ ...form, ownershipType: e.target.value })}>
                    <option value="">— not set —</option>
                    <option value="OWNED">Owned</option>
                    <option value="LEASED">Leased</option>
                    <option value="RENTED">Rented</option>
                    <option value="DONATED">Donated</option>
                  </Select>
                </div>
                <div>
                  <label htmlFor="asset-field-serial" className="block text-xs font-medium text-gray-500 mb-1">Serial number</label>
                  <Input id="asset-field-serial" value={form.serialNumber} onChange={(e) => setForm({ ...form, serialNumber: e.target.value })} />
                </div>
              </div>
            </section>

            <section>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 mb-2">Purchase &amp; depreciation</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="asset-field-purchaseDate" className="block text-xs font-medium text-gray-500 mb-1">Purchase date</label>
                  <Input id="asset-field-purchaseDate" type="date" value={form.purchaseDate} onChange={(e) => setForm({ ...form, purchaseDate: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="asset-field-warrantyUntil" className="block text-xs font-medium text-gray-500 mb-1">Warranty until</label>
                  <Input id="asset-field-warrantyUntil" type="date" value={form.warrantyUntil} onChange={(e) => setForm({ ...form, warrantyUntil: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="asset-field-purchaseCost" className="block text-xs font-medium text-gray-500 mb-1">Purchase cost ({currency})</label>
                  <Input id="asset-field-purchaseCost" type="number" min={0} value={form.purchaseCost} onChange={(e) => setForm({ ...form, purchaseCost: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="asset-field-residual" className="block text-xs font-medium text-gray-500 mb-1">Residual / salvage value ({currency})</label>
                  <Input id="asset-field-residual" type="number" min={0} value={form.residualValue} onChange={(e) => setForm({ ...form, residualValue: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="asset-field-supplier" className="block text-xs font-medium text-gray-500 mb-1">Supplier</label>
                  <Input
                    id="asset-field-supplier-search"
                    value={supplierSearch}
                    onChange={(e) => setSupplierSearch(e.target.value)}
                    placeholder="Type to search supplier name…"
                    className="mb-1"
                  />
                  <Select id="asset-field-supplier" value={form.supplierId} onChange={(e) => setForm({ ...form, supplierId: e.target.value })}>
                    <option value="">— none —</option>
                    {form.supplierId && !suppliers.some((s) => s.id === form.supplierId) && (
                      <option value={form.supplierId}>{form.supplierId}</option>
                    )}
                    {suppliers
                      .filter((s) => !supplierSearch.trim() || s.name.toLowerCase().includes(supplierSearch.trim().toLowerCase()))
                      .map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </Select>
                </div>
                <div>
                  <label htmlFor="asset-field-invoiceRef" className="block text-xs font-medium text-gray-500 mb-1">Invoice / PO reference</label>
                  <Input id="asset-field-invoiceRef" value={form.invoiceRef} onChange={(e) => setForm({ ...form, invoiceRef: e.target.value })} placeholder="e.g. INV-2026-045" />
                </div>
                <div>
                  <label htmlFor="asset-field-usefulLife" className="block text-xs font-medium text-gray-500 mb-1">Useful life (years)</label>
                  <Input id="asset-field-usefulLife" type="number" min={1} value={form.usefulLifeYears} onChange={(e) => setForm({ ...form, usefulLifeYears: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="asset-field-depreciation" className="block text-xs font-medium text-gray-500 mb-1">Depreciation method</label>
                  <Input id="asset-field-depreciation" value={form.depreciationMethod} onChange={(e) => setForm({ ...form, depreciationMethod: e.target.value })} placeholder="e.g. STRAIGHT_LINE" />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="asset-field-description" className="block text-xs font-medium text-gray-500 mb-1">Description</label>
                  <Input id="asset-field-description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
                </div>
              </div>
            </section>
          </div>
        </Modal>
      )}

      {/* detail with movement history (§16/§40) */}
      {detail && (
        <Modal title={`${detail.assetCode} — ${detail.name}`} onClose={() => setDetail(null)} wide>
          {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
          {/* Sections sit behind tabs at the very top, so the open one gets the
              whole dialog height instead of sharing it with three others. */}
          <div className="flex flex-wrap gap-1 border-b border-gray-200 mb-3">
            {detailTabDefs.map((t) => (
              <button
                key={t.key}
                type="button"
                className={`px-3 py-2 text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors ${
                  detailTab === t.key
                    ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
                    : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
                }`}
                onClick={() => setDetailTab(t.key)}
              >
                {t.label}{t.key === 'details' ? '' : ` (${t.count})`}
              </button>
            ))}
          </div>
          <div className={detailTab === 'details' ? '' : 'hidden'}>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <span className="text-xs text-gray-400">Scan the printed label to open this asset on a signed-in device</span>
            <div className="flex flex-wrap gap-2">
              {canManage && detail.status !== 'DISPOSED' && detail.status !== 'LOST' && (
                <Button variant="ghost" disabled={verifyBusy} onClick={() => void verifyAsset(detail.id)}>
                  {verifyBusy ? 'Saving…' : 'Mark verified (stock-take)'}
                </Button>
              )}
              <Button variant="ghost" onClick={() => setQrAsset({ id: detail.id, assetCode: detail.assetCode, name: detail.name })}>
                <NavGlyph name="tag" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> QR label
              </Button>
            </div>
          </div>
          {/* Asset photo — one picture, replaceable. Stored privately and shown
              only through the token-guarded endpoint. */}
          <div className="mb-4 flex flex-wrap items-start gap-4">
            <div className="w-44 h-32 shrink-0 rounded-lg border border-gray-200 bg-gray-50 overflow-hidden flex items-center justify-center">
              {photoUrl ? (
                <button
                  type="button"
                  title="View photo"
                  aria-label={`View ${detail.assetCode} photo`}
                  className="w-full h-full"
                  onClick={() => setPhotoModal({ assetId: detail.id, code: detail.assetCode, name: detail.name, version: detail.photo?.updatedAt ?? null })}
                >
                  <img src={photoUrl} alt={`${detail.assetCode} photo`} className="w-full h-full object-cover" />
                </button>
              ) : (
                <span className="text-xs text-gray-400">No photo</span>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <span className="text-gray-400 text-xs block mb-1">Photo · JPEG / PNG / WebP, max 5 MB</span>
              <span className="text-[11px] text-gray-400 block mb-2">Location data (EXIF/GPS) is removed on upload.</span>
              {detail.photo && (
                <span className="text-xs text-gray-500 block mb-2">
                  {detail.photo.size ? `${Math.round(detail.photo.size / 1024)} KB` : ''}
                  {detail.photo.updatedAt ? ` · updated ${detail.photo.updatedAt.slice(0, 10)}` : ''}
                </span>
              )}
              {canManage && (
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    className={`inline-flex items-center rounded-lg px-3 py-1.5 text-sm font-medium cursor-pointer ${
                      photoBusy ? 'bg-gray-200 text-gray-500' : 'bg-yellow-600 text-white hover:bg-yellow-700'
                    }`}
                  >
                    {photoBusy ? 'Uploading…' : detail.photo ? 'Replace photo' : 'Upload photo'}
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="hidden"
                      disabled={photoBusy}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.currentTarget.value = ''; // picking the same file again must still fire
                        if (file) void uploadPhoto(file);
                      }}
                    />
                  </label>
                  {detail.photo && (
                    <Button variant="ghost" onClick={() => void removePhoto()} disabled={photoBusy}>
                      Remove
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm mb-4">
            <div><span className="text-gray-400 text-xs block">Status</span>{statusBadge(detail.status)}</div>
            <div>
              <span className="text-gray-400 text-xs block">Linked vehicle</span>
              {detail.vehicle ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Link to="/fleet" className="font-mono text-blue-700 hover:underline">{detail.vehicle.vehicleNo}</Link>
                  <Badge color={vehicleStatusColor(detail.vehicle.status)}>{detail.vehicle.status}</Badge>
                </span>
              ) : '—'}
            </div>
            <div>
              <span className="text-gray-400 text-xs block">Maintenance</span>
              {openMaintenance.length ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Badge color="yellow">UNDER MAINTENANCE</Badge>
                  <span className="text-xs text-gray-500">{openMaintenance.map((r) => r.code).join(', ')}</span>
                </span>
              ) : latestMaintenance ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Badge color={latestMaintenance.status === 'COMPLETED' ? 'green' : latestMaintenance.status === 'CANCELLED' ? 'red' : 'yellow'}>
                    {latestMaintenance.status}
                  </Badge>
                  <span className="text-xs text-gray-500">{latestMaintenance.code}</span>
                </span>
              ) : <span className="text-gray-400">No service records</span>}
            </div>
            <div><span className="text-gray-400 text-xs block">Category</span>{detail.category?.name ?? '—'}</div>
            <div><span className="text-gray-400 text-xs block">Location</span>{detail.location?.name ?? '—'}</div>
            <div><span className="text-gray-400 text-xs block">Owning department</span>{detail.department?.name ?? '—'}</div>
            <div><span className="text-gray-400 text-xs block">Custodian</span>{detail.custodian ?? '—'}</div>
            <div><span className="text-gray-400 text-xs block">Custodian account</span>{detail.custodianUser?.username ? `@${detail.custodianUser.username}` : '—'}</div>
            <div><span className="text-gray-400 text-xs block">Condition</span>{conditionLabel(detail.condition)}</div>
            <div><span className="text-gray-400 text-xs block">Ownership type</span>{ownershipTypeLabel(detail.ownershipType)}</div>
            <div><span className="text-gray-400 text-xs block">Serial</span><span className="font-mono text-xs">{detail.serialNumber ?? '—'}</span></div>
            <div><span className="text-gray-400 text-xs block">Cost</span>{detail.purchaseCost ? Number(detail.purchaseCost).toLocaleString() : '—'}</div>
            <div><span className="text-gray-400 text-xs block">Residual value</span>{detail.residualValue ? Number(detail.residualValue).toLocaleString() : '—'}</div>
            <div><span className="text-gray-400 text-xs block">Invoice / PO ref</span>{detail.invoiceRef ?? '—'}</div>
            <div><span className="text-gray-400 text-xs block">Supplier</span>{detail.supplier?.name ?? '—'}</div>
            <div><span className="text-gray-400 text-xs block">Useful life</span>{detail.usefulLifeYears != null ? String(detail.usefulLifeYears) + ' years' : '—'}</div>
            <div><span className="text-gray-400 text-xs block">Depreciation</span>{detail.depreciationMethod ?? '—'}</div>
            <div><span className="text-gray-400 text-xs block">Brand / Model</span>{[detail.brand, detail.model].filter(Boolean).join(' / ') || '—'}</div>
            <div><span className="text-gray-400 text-xs block">Purchase date</span>{detail.purchaseDate ? detail.purchaseDate.slice(0, 10) : '—'}</div>
            <div><span className="text-gray-400 text-xs block">Warranty until</span>{detail.warrantyUntil ? detail.warrantyUntil.slice(0, 10) : '—'}</div>
            <div><span className="text-gray-400 text-xs block">Last verified</span>{detail.lastVerifiedAt ? detail.lastVerifiedAt.slice(0, 10) : '—'}</div>
            <div><span className="text-gray-400 text-xs block">Acquired via</span>{detail.poItems.map((p) => p.purchaseOrder.poNumber).join(', ') || '—'}</div>
            {detail.wipedAt && <div><span className="text-gray-400 text-xs block">Data wiped</span>{detail.wipedAt.slice(0, 10)}</div>}
            {detail.disposalDate && <div><span className="text-gray-400 text-xs block">Disposal date</span>{detail.disposalDate.slice(0, 10)}</div>}
            {detail.disposalMethod && <div><span className="text-gray-400 text-xs block">Disposal method</span>{disposalMethodLabel(detail.disposalMethod)}</div>}
            {detail.disposalProceeds != null && <div><span className="text-gray-400 text-xs block">Disposal proceeds</span>{Number(detail.disposalProceeds).toLocaleString()}</div>}
            {detail.disposalApprovedBy && <div><span className="text-gray-400 text-xs block">Disposal approved by</span>{detail.disposalApprovedBy}</div>}
            {detail.disposalNote && (
              <div className="col-span-2 sm:col-span-3">
                <span className="text-gray-400 text-xs block">Disposal note</span>
                {detail.disposalNote}
              </div>
            )}
          </div>
          {detail.category?.specFields?.length ? (
            <div className="mb-4">
              <h3 className="text-sm font-semibold text-gray-700 mb-2">Specifications</h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
                {detail.category.specFields.map((f) => (
                  <div key={f.key}>
                    <span className="text-gray-400 text-xs block">{f.label}</span>
                    {detail.specs?.[f.key] || <span className="text-gray-300">—</span>}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {detail.description && <p className="text-sm text-gray-600 mb-4">{detail.description}</p>}
          <AttachmentPanel
            listUrl={`/attachments/asset/${detail.id}`}
            uploadUrl={`/api/attachments/upload?assetId=${detail.id}`}
            canAttach={hasPermission('attachments.use')}
            title="Invoice / bill attachments"
            emptyText="No bill attached yet — add the vendor's bill photo or PDF."
          />

          </div>

          {/* Parts fitted into this asset (a cartridge in a printer): the same link
              that puts the part's price on this asset's cost of ownership. */}
          <div className={`mb-4 ${detailTab === 'components' ? '' : 'hidden'}`}>
            {detail.installedIn.filter((l) => !l.removedAt).map((l) => (
              <div key={l.id} className="mb-2 text-sm">
                <span className="text-gray-400 text-xs block">Installed in</span>
                <button type="button" className="text-blue-600 hover:underline" onClick={() => void openAsset(l.parent.id)}>
                  <NavGlyph name="fileText" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {l.parent.assetCode} — {l.parent.name}
                </button>
              </div>
            ))}
            {detailParts.length === 0 ? (
              <Empty label="No components fitted" />
            ) : (
              <ul className="divide-y divide-gray-100 text-sm">
                {detailParts.slice(safePartsPage * DETAIL_PAGE_SIZE, (safePartsPage + 1) * DETAIL_PAGE_SIZE).map((p) => (
                  <li key={p.id} className="py-2 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <span className="font-medium text-gray-800">{p.component.assetCode}</span>
                      <span className="text-gray-500"> — {p.component.name}</span>
                      <div className="text-xs text-gray-400">
                        {p.removedAt ? `removed ${p.removedAt.slice(0, 10)}` : `fitted ${p.installedAt.slice(0, 10)}`}
                        {p.component.purchaseCost
                          ? ` · ${Number(p.component.purchaseCost).toLocaleString()} ${currency} on this asset`
                          : ''}
                        {p.note ? ` · ${p.note}` : ''}
                      </div>
                    </div>
                    {canManage && !p.removedAt && (
                      <div className="flex gap-2 shrink-0">
                        <button type="button" className="text-xs text-gray-600 hover:underline" onClick={() => void removePart(p.id, false)}>
                          Remove
                        </button>
                        <button type="button" className="text-xs text-red-600 hover:underline" onClick={() => void removePart(p.id, true)}>
                          Used up
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <Pager
              page={safePartsPage}
              pageCount={partsPageCount}
              total={detailParts.length}
              from={detailParts.length ? safePartsPage * DETAIL_PAGE_SIZE + 1 : 0}
              to={Math.min(detailParts.length, (safePartsPage + 1) * DETAIL_PAGE_SIZE)}
              onChange={setPartsPage}
            />
            {canManage && (
              <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center mt-2">
                <Select value={installPick} onChange={(e) => setInstallPick(e.target.value)} className="!w-full sm:!w-72">
                  <option value="">— pick an asset to fit —</option>
                  {rows
                    .filter((r) => r.id !== detail.id && r.status !== 'DISPOSED')
                    .map((r) => (
                      <option key={r.id} value={r.id}>{r.assetCode} — {r.name}</option>
                    ))}
                </Select>
                <Button variant="ghost" disabled={!installPick} onClick={() => void installPart()}>
                  + Fit component
                </Button>
              </div>
            )}
            <p className="text-[11px] text-gray-400 mt-1">
              A part bought as its own asset (a toner cartridge) is fitted here: its price moves onto this asset's cost
              ledger and the part shows IN_USE. Parts that are never reused again are better kept as Inventory stock and
              issued to the asset.
            </p>
          </div>

          {/* Peripherals attached to this asset (monitor/keyboard/mouse on a
              desktop). Unlike installed parts, the link moves no cost and
              leaves the peripheral's own status/value untouched. */}
          <div className={`mb-4 ${detailTab === 'peripherals' ? '' : 'hidden'}`}>
            {detail.accessoryOf.filter((l) => !l.detachedAt).map((l) => (
              <div key={l.id} className="mb-2 text-sm">
                <span className="text-gray-400 text-xs block">Attached to</span>
                <button type="button" className="text-blue-600 hover:underline" onClick={() => void openAsset(l.parent.id)}>
                  <NavGlyph name="fileText" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {l.parent.assetCode} — {l.parent.name}
                </button>
              </div>
            ))}
            {detailAccessories.length === 0 ? (
              <Empty label="No peripherals attached" />
            ) : (
              <ul className="divide-y divide-gray-100 text-sm">
                {detailAccessories.map((p) => (
                  <li key={p.id} className="py-2 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <span className="font-medium text-gray-800">{p.accessory.assetCode}</span>
                      <span className="text-gray-500"> — {p.accessory.name}</span>
                      <div className="text-xs text-gray-400">
                        {p.detachedAt ? `detached ${p.detachedAt.slice(0, 10)}` : `attached ${p.attachedAt.slice(0, 10)}`}
                        {p.accessory.category?.name ? ` · ${p.accessory.category.name}` : ''}
                        {p.accessory.status ? ` · ${p.accessory.status}` : ''}
                        {p.note ? ` · ${p.note}` : ''}
                      </div>
                    </div>
                    {canManage && !p.detachedAt && (
                      <button type="button" className="text-xs text-gray-600 hover:underline shrink-0" onClick={() => void detachAccessory(p.id)}>
                        Detach
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {canManage && (
              <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center mt-2">
                <Select value={accessoryPick} onChange={(e) => setAccessoryPick(e.target.value)} className="!w-full sm:!w-72">
                  <option value="">— pick a peripheral to attach —</option>
                  {rows
                    .filter((r) => r.id !== detail.id && r.status !== 'DISPOSED')
                    .map((r) => (
                      <option key={r.id} value={r.id}>{r.assetCode} — {r.name}</option>
                    ))}
                </Select>
                <Button variant="ghost" disabled={!accessoryPick} onClick={() => void attachAccessory()}>
                  + Attach peripheral
                </Button>
              </div>
            )}
            <p className="text-[11px] text-gray-400 mt-1">
              A monitor, keyboard or mouse attached here keeps its own asset code, cost, warranty and status — only the link is recorded.
              Detaching returns it to the store (IN_STORAGE).
            </p>
          </div>

          {/* §14.5 cost ledger — purchase price + everything spent since */}
          <div className={detailTab === 'cost' ? '' : 'hidden'}>
          <div className="flex items-center justify-between gap-2 mb-2">
            <h3 className="text-sm font-semibold text-gray-700">Cost &amp; spending</h3>
            {canManage && (
              <Link to="/spend" className="text-sm text-blue-700 hover:underline">+ Add cost on Spend Entry</Link>
            )}
          </div>
          <div className="grid grid-cols-3 gap-3 text-sm mb-3">
            <div>
              <span className="text-gray-400 text-xs block">Purchase cost</span>
              <span className="tabular-nums">{detail.costSummary.purchaseCost.toLocaleString()}</span>
            </div>
            <div>
              <span className="text-gray-400 text-xs block">Spent since ({detail.costSummary.entries})</span>
              <span className="tabular-nums">{detail.costSummary.recordedCost.toLocaleString()}</span>
            </div>
            <div>
              <span className="text-gray-400 text-xs block">Total cost</span>
              <span className="font-semibold tabular-nums">{detail.costSummary.totalCost.toLocaleString()}</span>
            </div>
          </div>
          {detail.costs.length === 0 ? (
            <Empty label="No costs recorded yet" />
          ) : (
            <ul className="divide-y divide-gray-100 text-sm mb-4">
              {detailCosts.slice(safeCostPage * DETAIL_PAGE_SIZE, (safeCostPage + 1) * DETAIL_PAGE_SIZE).map((c) => (
                <li key={c.id} className="py-2 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <span className="font-medium text-gray-800">{c.kind}</span>
                    <span className="text-gray-500"> — {c.description ?? '—'}</span>
                    {(c.supplier?.name || c.account?.name) && (
                      <div className="text-xs text-gray-400">
                        {[c.supplier?.name, c.account?.name].filter(Boolean).join(' · ')}
                      </div>
                    )}
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-medium tabular-nums">{Number(c.amount).toLocaleString()}</div>
                    <div className="text-xs text-gray-400">
                      {c.date.slice(0, 10)}{c.sourceType === 'INVOICE' ? ' · invoice' : ''}
                    </div>
                    {canManage && c.sourceType === 'MANUAL' && (
                      <button
                        type="button"
                        className="text-xs text-red-600 hover:underline mt-0.5"
                        onClick={() => setCostToDelete(c)}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <Pager
            page={safeCostPage}
            pageCount={costPageCount}
            total={detailCosts.length}
            from={detailCosts.length ? safeCostPage * DETAIL_PAGE_SIZE + 1 : 0}
            to={Math.min(detailCosts.length, (safeCostPage + 1) * DETAIL_PAGE_SIZE)}
            onChange={setCostPage}
          />
          </div>

          <div className={detailTab === 'movement' ? '' : 'hidden'}>
          {detailMovements.length === 0 ? (
            <Empty label="No movements recorded" />
          ) : (
            <ul className="divide-y divide-gray-100 text-sm">
              {detailMovements.slice(safeMovePage * DETAIL_PAGE_SIZE, (safeMovePage + 1) * DETAIL_PAGE_SIZE).map((m) => (
                <li key={m.id} className="py-2 flex items-start justify-between gap-3">
                  <div>
                    <span className="font-medium text-gray-800">{m.type}</span>
                    <span className="text-gray-500">
                      {m.fromLocation?.name || m.toLocation?.name
                        ? ` — ${m.fromLocation?.name ?? '—'} → ${m.toLocation?.name ?? '—'}`
                        : ''}
                    </span>
                    {(m.fromCustodian || m.toCustodian) && m.fromCustodian !== m.toCustodian && (
                      <span className="text-gray-500">
                        {` — custodian: ${m.fromCustodian || '—'} → ${m.toCustodian || '—'}`}
                      </span>
                    )}
                    {m.note && <div className="text-xs text-gray-400">{m.note}</div>}
                  </div>
                  <div className="text-right text-xs text-gray-400 shrink-0">
                    <div>{m.createdAt.slice(0, 10)}</div>
                    <div>{m.createdBy?.username}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <Pager
            page={safeMovePage}
            pageCount={movePageCount}
            total={detailMovements.length}
            from={detailMovements.length ? safeMovePage * DETAIL_PAGE_SIZE + 1 : 0}
            to={Math.min(detailMovements.length, (safeMovePage + 1) * DETAIL_PAGE_SIZE)}
            onChange={setMovePage}
          />
          </div>
        </Modal>
      )}

      {qrBulkOpen && (
        <Modal title={`Print QR labels (${rows.length})`} onClose={() => setQrBulkOpen(false)} xl>
          {rows.length === 0 ? (
            <Empty label="No assets match the filters" />
          ) : (
            <QrLabelBulk assets={rows.map((a) => ({ id: a.id, assetCode: a.assetCode, name: a.name }))} />
          )}
        </Modal>
      )}

      {importOpen && (
        <Modal title="Import assets from CSV" onClose={() => setImportOpen(false)} error={importError ?? undefined} wide>
          <p className="text-xs text-gray-500 mb-3">
            One row per asset. Columns: <span className="font-mono">name, category, brand, model, serialNumber, custodian, location,
            purchaseDate, purchaseCost, usefulLifeYears, depreciationMethod, warrantyUntil</span> plus the category’s spec fields
            (e.g. cpu, ram, storage, gpu). Leave assetCode blank to auto-generate. Valid rows are imported; invalid rows are skipped and listed.
          </p>
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => { setImportFile(e.target.files?.[0] ?? null); setImportResult(null); }}
            />
            <Button variant="ghost" disabled={!importFile || importBusy} onClick={() => void runImport(true)}>
              {importBusy ? 'Checking…' : 'Check (dry run)'}
            </Button>
            <Button disabled={!importFile || importBusy} onClick={() => void runImport(false)}>
              {importBusy ? 'Importing…' : 'Import valid rows'}
            </Button>
          </div>
          {importResult && (
            <div className="text-sm space-y-2">
              <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
                {importResult.dryRun ? 'Dry run — nothing written. ' : ''}
                Total rows: {importResult.total} · valid: {importResult.valid} · imported: {importResult.imported} · failed: {importResult.failed}
              </div>
              {importResult.warnings.length > 0 && (
                <ul className="text-xs text-amber-700 list-disc pl-5">
                  {importResult.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              )}
              {importResult.errors.length > 0 && (
                <ul className="max-h-60 overflow-auto rounded-lg border border-red-200 bg-red-50/50 p-2 text-xs text-red-700 space-y-1">
                  {importResult.errors.map((e, i) => (
                    <li key={i}>Row {e.row}{e.column ? ` · ${e.column}` : ''}: {e.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => setImportOpen(false)}>Close</Button>
          </div>
        </Modal>
      )}

      {qrAsset && (
        <Modal title={`QR label — ${qrAsset.assetCode}`} onClose={() => setQrAsset(null)}>
          <QrLabel assetId={qrAsset.id} assetCode={qrAsset.assetCode} name={qrAsset.name} />
        </Modal>
      )}

      {/* full-size photo — opened from a register thumbnail or the detail picture */}
      {photoModal && (
        <Modal title={`${photoModal.code} — photo`} onClose={() => setPhotoModal(null)} wide backdropClassName="bg-slate-900/90">
          <p className="text-sm text-gray-600 mb-3">{photoModal.name}</p>
          <PhotoModalBody assetId={photoModal.assetId} version={photoModal.version} />
          <p className="text-[11px] text-gray-400 mt-3">
            Served through the signed-in photo route — the picture is never a public file.
          </p>
        </Modal>
      )}

      {/* §11.1 bulk assign */}
      {bulkAssign && (
        <Modal title={`Assign ${selected.size} selected asset(s)`} onClose={() => { setBulkAssign(null); setError(null); }} error={error}>
          <div className="space-y-3">
            <p className="text-xs text-gray-500">
              Each selected asset gets its own TRANSFER movement. DISPOSED and LOST assets cannot be assigned.
            </p>
            <div>
              <label htmlFor="bulk-custodian" className="block text-xs font-medium text-gray-500 mb-1">Custodian</label>
              <CustodianPicker
                id="bulk-custodian"
                users={employees}
                custodians={custodians}
                departments={departments}
                value={bulkAssign.custodian}
                valueUserId={bulkAssign.custodianUserId}
                onChange={(name, userId) => setBulkAssign({ ...bulkAssign, custodian: name, custodianUserId: userId ?? '' })}
                noneLabel="— keep current —"
                placeholder="Search employee or department (leave empty to keep current)…"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">New location</label>
              <Select value={bulkAssign.locationId} onChange={(e) => setBulkAssign({ ...bulkAssign, locationId: e.target.value })}>
                <option value="">— keep current —</option>
                {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Note</label>
              <Input value={bulkAssign.note} onChange={(e) => setBulkAssign({ ...bulkAssign, note: e.target.value })} placeholder="e.g. Handover to new user" />
            </div>
            {bulkAssign.hasAccessories && (
              <IncludePeripheralsToggle
                checked={bulkAssign.includeAccessories}
                onChange={(checked) => setBulkAssign({ ...bulkAssign, includeAccessories: checked })}
                label="Also assign attached peripherals"
                hint="Moves peripherals attached to the selected assets to the same location and custodian."
              />
            )}
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => { setBulkAssign(null); setError(null); }}>Cancel</Button>
            <Button disabled={bulkBusy || (!bulkAssign.custodian && !bulkAssign.locationId)} onClick={() => void submitBulkAssign()}>
              {bulkBusy ? 'Assigning…' : 'Assign'}
            </Button>
          </div>
        </Modal>
      )}

      {/* transfer (§40) */}
      {transfer && (
        <Modal title={`Transfer — ${transfer.name}`} onClose={() => setTransfer(null)} error={error}>
          <div className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">New location</label>
              <Select value={transfer.toLocationId} onChange={(e) => setTransfer({ ...transfer, toLocationId: e.target.value })}>
                <option value="">— keep current —</option>
                {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </Select>
            </div>
            <div>
              <label htmlFor="transfer-custodian" className="block text-xs font-medium text-gray-500 mb-1">Custodian</label>
              <CustodianPicker
                id="transfer-custodian"
                users={employees}
                custodians={custodians}
                departments={departments}
                value={transfer.custodian}
                valueUserId={transfer.custodianUserId}
                onChange={(name, userId) => setTransfer({ ...transfer, custodian: name, custodianUserId: userId ?? '' })}
                noneLabel="— keep current —"
                placeholder="Search employee or department (leave empty to keep current)…"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Note</label>
              <Input value={transfer.note} onChange={(e) => setTransfer({ ...transfer, note: e.target.value })} placeholder="Reason for the move" />
            </div>
            {transfer.hasAccessories && (
              <IncludePeripheralsToggle
                checked={transfer.includeAccessories}
                onChange={(checked) => setTransfer({ ...transfer, includeAccessories: checked })}
                label="Also transfer attached peripherals"
                hint="Moves the attached peripherals to the same location and custodian."
              />
            )}
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => setTransfer(null)}>Cancel</Button>
            <Button onClick={() => void submitTransfer()}>Transfer</Button>
          </div>
        </Modal>
      )}

      {/* remove a hand-typed cost row (invoice rows are refused by the API) */}
      {costToDelete && (
        <ConfirmDialog
          title={`Remove this ${costToDelete.kind.toLowerCase()} cost?`}
          description={`${Number(costToDelete.amount).toLocaleString()} ${currency} on ${costToDelete.date.slice(0, 10)} will be removed from this asset's history.`}
          variant="danger"
          confirmLabel="Remove"
          onClose={() => setCostToDelete(null)}
          onConfirm={async () => { await removeCostEntry(costToDelete); }}
        />
      )}

      {/* delete — §66: procurement-linked assets are refused by the API */}
      {toDelete && (
        <ConfirmDialog
          title={`Delete ${toDelete.assetCode}?`}
          description="Only unused assets can be deleted. Assets with procurement history must be set to DISPOSED instead (the delete API enforces this)."
          variant="danger"
          confirmLabel="Delete"
          onClose={() => setToDelete(null)}
          onConfirm={async () => {
            await api(`/assets/${toDelete.id}`, { method: 'DELETE' });
            setToDelete(null);
            await load();
          }}
        />
      )}
    </div>
  );
}
