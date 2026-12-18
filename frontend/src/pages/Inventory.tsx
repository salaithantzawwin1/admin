import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { NavGlyph, type NavIconName } from '../components/NavIcons';
import { api, ApiError, getToken, hasPermission, isDuplicateError, duplicateDialogText } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { Badge, Button, Card, Empty, Input, NumberField, PageHeader, RowMenu, Select, Textarea } from '../components/ui';
import { fmtDate, fmtDateTime, fmtTime } from '../util/yangonTime';
import { usePrCurrency } from '../util/pricing';
import { useLatestRequest } from '../util/latestRequest';
import { TicketImg } from '../components/TicketMedia';
import { ZoomableImage } from '../components/ZoomableImage';

interface Item {
  id: string;
  code: string;
  name: string;
  category: string;
  unit: string;
  balance: number;
  /** promised to approved requests that have not been handed over yet */
  reserved?: number;
  /** balance − reserved: what a new request can actually draw on */
  available?: number;
  minStock: number;
  reorderLevel?: number | null;
  description?: string;
  isActive: boolean;
  imageStoredName?: string | null;
  lastUnitPrice?: number | string | null;
  updatedAt?: string;
  low?: boolean;
  out?: boolean;
}

interface SpendingEntry { quantity: number; unitPrice: number | null; reference: string | null; supplier?: string | null; createdAt: string }
interface ReorderRow {
  itemId: string; code: string; name: string; unit: string;
  balance: number; reserved: number; available: number;
  threshold: number; reorderLevel: number | null;
  suggestedQty: number; lastUnitPrice: number | null; estimatedCost: number | null;
}
interface Supplier { id: string; name: string; phone?: string | null; address?: string | null; note?: string | null; isActive: boolean }
interface Spending {
  monthStart: string;
  monthEnd: string;
  total: number;
  suppliers: { supplier: string; qty: number; cost: number; avgUnitPrice: number | null; noPrice: boolean }[];
  items: { itemId: string; code: string; name: string; unit: string; qty: number; cost: number; avgUnitPrice: number | null; noPrice: boolean; estimated?: boolean; entries: SpendingEntry[] }[];
}

interface SupplyLine {
  id: string;
  itemId: string;
  quantity: number;
  status: string;
  fulfilledQty: number;
  item?: { code: string; name: string; unit: string; balance?: number; reserved?: number; available?: number };
}

interface SupplyHeader {
  status: string;
  note?: string;
  expectedReadyOn?: string | null;
  purchaseNote?: string | null;
  readyAt?: string | null;
  handedOverByName?: string | null;
  receivedByName?: string | null;
  receivedConfirmedAt?: string | null;
}

/** OSR → PR → PO → GRN, as returned on the supply header. */
interface PurchaseLink {
  request: { id?: string; docNumber: string; status: string };
  purchaseOrders: { poNumber: string; status: string; supplier?: { name: string } | null; goodsReceipts: { grnNumber: string }[] }[];
}

type SupplyWithChain = SupplyHeader & { purchaseRequests?: PurchaseLink[] };

interface MyRequest {
  id: string;
  docNumber: string;
  status: string;
  createdAt: string;
  supplyRequest?: (SupplyWithChain & { lines: SupplyLine[] }) | null;
}

interface PendingRequest {
  id: string;
  docNumber: string;
  createdAt: string;
  status?: string;
  requester?: { fullName: string } | null;
  department?: { name: string } | null;
  supplyRequest?: (SupplyWithChain & { lines: (SupplyLine & { item: { code: string; name: string; unit: string; balance: number } })[] }) | null;
}

interface ConsumptionRow { name: string; code?: string; unit?: string; qty: number; value: number; lines: number; unpriced: number }
interface Consumption {
  totalQty: number;
  totalValue: number;
  unpricedLines: number;
  departments: ConsumptionRow[];
  items: ConsumptionRow[];
}

interface Txn {
  id: string;
  type: string;
  quantity: number;
  balanceAfter: number;
  reference?: string;
  unitPrice?: number | string | null;
  createdAt: string;
  createdBy?: { fullName: string } | null;
  // Who/What enrichment (ISSUE rows): who received the stock + linked request title
  issuedTo?: string | null;
  requestTitle?: string | null;
}

const ITEM_CATEGORIES = ['STATIONERY', 'BOOKS', 'PAPER', 'ELECTRONICS', 'CLEANING', 'KITCHEN', 'FURNITURE', 'IT_SUPPLIES', 'OTHER'];

const STATUS_COLORS: Record<string, 'gray' | 'green' | 'red' | 'blue' | 'yellow' | 'teal'> = {
  PENDING: 'yellow',
  PURCHASING: 'blue',
  READY_FOR_PICKUP: 'teal',
  APPROVED: 'green',
  REJECTED: 'red',
  FULFILLED: 'green',
  PARTIAL: 'blue',
  COMPLETED: 'teal',
  CANCELLED: 'gray',
};

/** Requester-facing supply stages — the document status no longer tells the story. */
const SUPPLY_STAGE_LABEL: Record<string, string> = {
  PENDING: 'Approved — preparing',
  PURCHASING: 'Buying',
  READY_FOR_PICKUP: 'Ready to collect',
  PARTIAL: 'Partly handed over',
  FULFILLED: 'Handed over',
  REJECTED: 'Rejected',
};

/** Local YYYY-MM-DD for a date input (offset in days from today). */
function dayInput(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

type Tab = 'catalog' | 'management' | 'purchases';
type MgmtTab = 'queue' | 'restock' | 'alerts' | 'reorder' | 'items' | 'usage';

const ITEMS_PER_PAGE = 10;

/** Shrink + convert any picked image to a small square-ish JPEG before upload (5 MB → ~50 KB). */
async function resizeToJpeg(file: File, maxDim = 512, quality = 0.82): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas not supported in this browser');
  ctx.drawImage(bitmap, 0, 0, w, h);
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Resize failed'))), 'image/jpeg', quality);
  });
}

// item images are JWT-protected — an <img> cannot send the header, so TicketImg
// mints a short-lived single-use ticket for the path (never the JWT itself)
const itemImagePath = (i: Item) => `/api/inventory/items/${i.id}/image`;

/** Free stock = shelf minus what other approved requests have already claimed. */
const freeOf = (item?: { available?: number; balance?: number } | null) => item?.available ?? item?.balance ?? 0;

interface ReservedBlock {
  message: string;
  lines: { code: string; name: string; requested: number; balance: number; reserved: number; available: number }[];
}

/** A hand-over the server refused because another request holds the stock. */
const reservedBlockFrom = (e: unknown): ReservedBlock | null => {
  if (!(e instanceof ApiError)) return null;
  const d = e.details as { code?: string; message?: string; lines?: ReservedBlock['lines'] } | undefined;
  return d?.code === 'STOCK_RESERVED' && Array.isArray(d.lines)
    ? { message: d.message ?? 'Stock is reserved for another request', lines: d.lines }
    : null;
};

/** Stock health: 100% ≈ 3× the alert threshold (or full when no threshold set). */
const stockPct = (i: Item) => {
  if (i.out) return 0;
  const free = freeOf(i);
  const target = i.minStock > 0 ? i.minStock * 3 : Math.max(free, 1);
  return Math.min(100, Math.round((free / target) * 100));
};

const spendWindow = (d: Date) => ({
  start: new Date(Date.UTC(d.getFullYear(), d.getMonth(), 1)).toISOString(),
  end: new Date(Date.UTC(d.getFullYear(), d.getMonth() + 1, 1)).toISOString(),
  label: d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
});

const fmtMoney = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });

export default function Inventory() {
  const currency = usePrCurrency();
  const canManage = hasPermission('inventory.manage');
  // /inventory/requests/mine is `requests.read.own` on the backend — a role
  // with inventory.read need not hold it, so the list is asked for only when
  // it can succeed.
  const canReadOwn = hasPermission('requests.read.own');
  // active tab lives in the URL (?tab=purchases) so refresh / back / shared links keep it
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab') as Tab | null;
  const tab: Tab = tabParam === 'management' || tabParam === 'purchases' ? tabParam : 'catalog';
  const setTab = (t: Tab) => setSearchParams(t === 'catalog' ? {} : { tab: t }, { replace: false });
  // Management sub-tab also lives in the URL (?tab=management&sub=restock)
  // so refresh / back / shared links land on the exact working view
  const mgmtParam = searchParams.get('sub') as MgmtTab | null;
  const mgmtTab: MgmtTab =
    mgmtParam === 'queue' || mgmtParam === 'restock' || mgmtParam === 'alerts' || mgmtParam === 'reorder' || mgmtParam === 'items' || mgmtParam === 'usage'
      ? mgmtParam
      : 'queue';
  const setMgmtTab = (m: MgmtTab) => setSearchParams({ tab: 'management', ...(m === 'queue' ? {} : { sub: m }) }, { replace: false });
  const [view, setView] = useState<'table' | 'grid'>(() =>
    localStorage.getItem('ams.inventoryView') === 'table' ? 'table' : 'grid',
  );
  const setViewPersist = (v: 'table' | 'grid') => {
    setView(v);
    try { localStorage.setItem('ams.inventoryView', v); } catch { /* private mode */ }
  };
  const [items, setItems] = useState<Item[]>([]);
  const [mine, setMine] = useState<MyRequest[]>([]);
  const [pending, setPending] = useState<PendingRequest[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // request modal state
  const [requestFor, setRequestFor] = useState<Item | null>(null);
  const [requestQty, setRequestQty] = useState(1);
  const [requestNote, setRequestNote] = useState('');

  // issue-to-asset modal: item is preselected, pick the asset + quantity
  const [issueFor, setIssueFor] = useState<Item | null>(null);
  const [issueAssets, setIssueAssets] = useState<{ id: string; assetCode: string; name: string }[]>([]);
  const [issueForm, setIssueForm] = useState({ assetId: '', quantity: 1, note: '' });
  const [issueBusy, setIssueBusy] = useState(false);
  const [issueError, setIssueError] = useState('');
  /** The exact issue body the server refused as a duplicate (409). */
  const [issueDupBody, setIssueDupBody] = useState<Record<string, unknown> | null>(null);
  const [issueDupMessage, setIssueDupMessage] = useState('');

  // multi-item cart for the "new request" flow
  const [cart, setCart] = useState<Record<string, number>>({});
  const [cartNote, setCartNote] = useState('');
  const [showCart, setShowCart] = useState(false);

  // restock form
  const [restock, setRestock] = useState({ itemId: '', quantity: 1, reference: '', unitPrice: '', supplierId: '', accountId: '' });
  // budget account for purchases (§9/§17) — optional, loaded on first use
  const [accounts, setAccounts] = useState<{ id: string; code?: string | null; name: string }[]>([]);

  // spending report + low-stock alert (management)
  const [spending, setSpending] = useState<Spending | null>(null);
  const [spendMonth, setSpendMonth] = useState(() => new Date());
  const [alertMsg, setAlertMsg] = useState('');
  const [alertBusy, setAlertBusy] = useState(false);
  const [reorder, setReorder] = useState<ReorderRow[]>([]);
  // items-master pagination
  const [itemPage, setItemPage] = useState(1);
  const [itemQuery, setItemQuery] = useState('');

  const [suppliers, setSuppliers] = useState<Supplier[]>([]);

  // item create/edit
  const [itemForm, setItemForm] = useState<Partial<Item> & { balance?: number } | null>(null);
  const [editingItem, setEditingItem] = useState<Item | null>(null);
  const [deletingItem, setDeletingItem] = useState<Item | null>(null);
  // reason-prompt dialogs (in-app, replaces window.prompt)
  const [cancelFor, setCancelFor] = useState<PendingRequest | null>(null);
  const [rejectFor, setRejectFor] = useState<PendingRequest | null>(null);
  // buying stage: the expected collection day the requester sees
  const [buyFor, setBuyFor] = useState<PendingRequest | null>(null);
  const [buyForm, setBuyForm] = useState({ date: '', note: '' });
  const [buyBusy, setBuyBusy] = useState(false);
  const [buyError, setBuyError] = useState('');
  // hand-over record — who collected the items at the counter (optional)
  const [handOverFor, setHandOverFor] = useState<PendingRequest | null>(null);
  const [handOverName, setHandOverName] = useState('');
  const [handOverBusy, setHandOverBusy] = useState(false);
  const [handOverError, setHandOverError] = useState('');
  const [reserveWarn, setReserveWarn] = useState<{ requestId: string; receivedByName?: string; info: ReservedBlock } | null>(null);
  // requester side: withdraw a request still awaiting approval
  const [withdrawFor, setWithdrawFor] = useState<MyRequest | null>(null);
  // requester side: fix items/quantities while the request is still pending
  const [editFor, setEditFor] = useState<MyRequest | null>(null);
  const [editDraft, setEditDraft] = useState<{ itemId: string; quantity: number }[]>([]);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');
  // consumption report (management)
  const [consumption, setConsumption] = useState<Consumption | null>(null);
  const [useMonth, setUseMonth] = useState(() => new Date());

  // history viewer
  const [historyFor, setHistoryFor] = useState<Item | null>(null);
  // Ledger modal filters — movement type + date window
  const [ledgerFilter, setLedgerFilter] = useState<'ALL' | 'IN' | 'OUT'>('ALL');
  const [ledgerFrom, setLedgerFrom] = useState('');
  const [ledgerTo, setLedgerTo] = useState('');
  const [history, setHistory] = useState<Txn[]>([]);
  const [lifetime, setLifetime] = useState<{ qty: number; cost: number; unit: string } | null>(null);

  // item photo preview (lightbox) + upload
  const [previewFor, setPreviewFor] = useState<Item | null>(null);
  const [imageFor, setImageFor] = useState<Item | null>(null);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState('');
  const [imageRemove, setImageRemove] = useState(false);
  const [imgBusy, setImgBusy] = useState(false);
  const [imgError, setImgError] = useState('');

  const openIssue = async (item: Item) => {
    setIssueFor(item);
    setIssueError('');
    setIssueDupBody(null);
    setIssueDupMessage('');
    setIssueForm({ assetId: '', quantity: 1, note: '' });
    if (issueAssets.length === 0) {
      try {
        setIssueAssets(await api<{ id: string; assetCode: string; name: string }[]>('/assets'));
      } catch {
        setIssueAssets([]);
      }
    }
  };

  const sendIssue = async (body: Record<string, unknown>): Promise<unknown> => {
    if (!issueFor) return null;
    setIssueError('');
    setIssueBusy(true);
    try {
      await api(`/inventory/items/${issueFor.id}/issue-to-asset`, { method: 'POST', body });
      setIssueDupBody(null);
      setIssueDupMessage('');
      setIssueFor(null);
      toast('Stock issued to asset');
      load();
      return null;
    } catch (e) {
      if (isDuplicateError(e)) {
        setIssueDupMessage(duplicateDialogText(e));
        setIssueDupBody(body);
      } else {
        setIssueError(e instanceof Error ? e.message : 'Failed to issue stock');
      }
      return e;
    } finally {
      setIssueBusy(false);
    }
  };

  const submitIssue = () => {
    if (!issueFor || !issueForm.assetId || !(issueForm.quantity > 0)) return;
    void sendIssue({
      assetId: issueForm.assetId,
      quantity: issueForm.quantity,
      note: issueForm.note.trim() || undefined,
    });
  };

  const resubmitIssueDuplicate = async () => {
    if (!issueDupBody) return;
    const err = await sendIssue({ ...issueDupBody, allowDuplicate: true });
    if (err && !isDuplicateError(err)) throw err;
  };

  const itemsLatest = useLatestRequest(); // only the newest item load may write the lists
  const spendLatest = useLatestRequest(); // only the newest spend month may write the chart
  const useLatest = useLatestRequest(); // only the newest usage month may write the usage tab

  const load = useCallback(() => {
    const still = itemsLatest.begin();
    api<Item[]>('/inventory/items').then((v) => { if (still()) setItems(v); }).catch((e) => { if (still()) setError(e.message); });
    if (canReadOwn) {
      api<MyRequest[]>('/inventory/requests/mine').then((v) => { if (still()) setMine(v); }).catch(() => { if (still()) setMine([]); });
    } else {
      setMine([]);
    }
    if (hasPermission('inventory.manage')) {
      api<PendingRequest[]>('/inventory/requests/pending').then((v) => { if (still()) setPending(v); }).catch(() => { if (still()) setPending([]); });
    }
  }, [canReadOwn]);
  useEffect(load, [load]);

  useEffect(() => {
    if (!canManage) return;
    const w = spendWindow(spendMonth);
    const still = spendLatest.begin();
    api<Spending>(`/inventory/spending?start=${w.start}&end=${w.end}`).then((v) => { if (still()) setSpending(v); }).catch(() => { if (still()) setSpending(null); });
    api<ReorderRow[]>('/inventory/reorder-suggestions').then((v) => { if (still()) setReorder(v); }).catch(() => { if (still()) setReorder([]); });
  }, [spendMonth, canManage]);

  // supply consumption for the management "Usage" tab — loaded on demand
  useEffect(() => {
    if (!canManage || mgmtTab !== 'usage') return;
    const w = spendWindow(useMonth);
    const still = useLatest.begin();
    api<Consumption>(`/inventory/consumption?start=${w.start}&end=${w.end}`).then((v) => { if (still()) setConsumption(v); }).catch(() => { if (still()) setConsumption(null); });
  }, [useMonth, mgmtTab, canManage]);

  // accounts feed the purchase's budget classification — optional, so a
  // missing grant or an empty master never blocks a restock
  const accountsLatest = useLatestRequest();
  const historyLatest = useLatestRequest();
  useEffect(() => {
    const still = accountsLatest.begin();
    void (async () => {
      try {
        const rows = await api<{ id: string; code?: string | null; name: string }[]>('/procurement/accounts');
        if (still()) setAccounts(rows);
      } catch {
        // no accounts.read → the picker stays empty and the purchase records without one
      }
    })();
    return () => { accountsLatest.cancel(); };
  }, [accountsLatest]);

  const loadSuppliers = useCallback(() => {
    if (!canManage) return;
    api<Supplier[]>('/inventory/suppliers').then(setSuppliers).catch(() => setSuppliers([]));
  }, [canManage]);
  useEffect(loadSuppliers, [loadSuppliers]);

  const openImageModal = (i: Item) => {
    setImageFor(i);
    setImageFile(null);
    setImageRemove(false);
    setImagePreview(''); // blob preview only — the stored image is rendered by TicketImg
    setImgError('');
  };

  const pickImage = (f: File | null) => {
    if (imagePreview.startsWith('blob:')) URL.revokeObjectURL(imagePreview);
    setImageRemove(false);
    setImageFile(f);
    setImagePreview(f ? URL.createObjectURL(f) : '');
  };

  const removePickedImage = () => {
    if (imagePreview.startsWith('blob:')) URL.revokeObjectURL(imagePreview);
    setImageFile(null);
    setImageRemove(true);
    setImagePreview('');
  };

  const closeImageModal = () => {
    if (imagePreview.startsWith('blob:')) URL.revokeObjectURL(imagePreview);
    setImageFor(null);
    setImageFile(null);
    setImagePreview('');
  };

  const saveImage = async () => {
    if (!imageFor) return;
    setImgBusy(true);
    setImgError('');
    try {
      if (imageFile) {
        const blob = await resizeToJpeg(imageFile);
        const fd = new FormData();
        fd.append('file', blob, 'item.jpg');
        const res = await fetch(`/api/inventory/items/${imageFor.id}/image`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${getToken()}` },
          body: fd,
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || 'Upload failed');
      } else if (imageRemove) {
        await api(`/inventory/items/${imageFor.id}/image`, { method: 'DELETE' });
      } else {
        setImgBusy(false);
        return;
      }
      if (imagePreview.startsWith('blob:')) URL.revokeObjectURL(imagePreview);
      setImageFor(null);
      setImageFile(null);
      setImagePreview('');
      load();
    } catch (e) {
      setImgError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setImgBusy(false);
    }
  };

  const openHistory = async (item: Item) => {
    setHistoryFor(item);
    setLifetime(null);
    setLedgerFilter('ALL');
    setLedgerFrom('');
    setLedgerTo('');
    const still = historyLatest.begin();
    try {
      const rows = await api<Txn[]>(`/inventory/items/${item.id}/history`);
      if (still()) setHistory(rows);
    } catch {
      if (still()) setHistory([]);
    }
    try {
      const totals = await api<{ itemId: string; qty: number; cost: number }[]>('/inventory/purchase-totals');
      if (!still()) return;
      const t = totals.find((x) => x.itemId === item.id);
      if (t) setLifetime({ qty: t.qty, cost: t.cost, unit: item.unit });
    } catch { /* totals are supplementary */ }
  };

  /** Full movement ledger CSV — Received/Issued with Who/When/What for the window. */
  const downloadLedgerCsv = async () => {
    setBusy(true);
    setError('');
    try {
      const w = spendWindow(spendMonth);
      const res = await fetch(`/api/inventory/ledger.csv?start=${w.start}&end=${w.end}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `stock-ledger-${spendMonth.getFullYear()}-${String(spendMonth.getMonth() + 1).padStart(2, '0')}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setBusy(false);
    }
  };

  const downloadCsv = async () => {
    setBusy(true);
    setError('');
    try {
      const w = spendWindow(spendMonth);
      const res = await fetch(`/api/inventory/spending.csv?start=${w.start}&end=${w.end}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `purchases-${spendMonth.getFullYear()}-${String(spendMonth.getMonth() + 1).padStart(2, '0')}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setBusy(false);
    }
  };

  /** Supply consumption CSV — per department / per item for the chosen month. */
  const downloadConsumptionCsv = async () => {
    setBusy(true);
    setError('');
    try {
      const w = spendWindow(useMonth);
      const res = await fetch(`/api/inventory/consumption.csv?start=${w.start}&end=${w.end}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `supply-consumption-${useMonth.getFullYear()}-${String(useMonth.getMonth() + 1).padStart(2, '0')}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setBusy(false);
    }
  };

  const submitCart = async () => {
    const lines = Object.entries(cart).filter(([, q]) => q > 0).map(([itemId, quantity]) => ({ itemId, quantity }));
    if (lines.length === 0) return;
    setBusy(true);
    setError('');
    try {
      await api('/inventory/requests', { method: 'POST', body: { items: lines, note: cartNote.trim() || undefined } });
      setCart({});
      setCartNote('');
      setShowCart(false);
      toast('Supply request submitted — Administration will review it.');
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  const submitSingle = async () => {
    if (!requestFor) return;
    setBusy(true);
    setError('');
    try {
      await api('/inventory/requests', {
        method: 'POST',
        body: { items: [{ itemId: requestFor.id, quantity: requestQty }], note: requestNote.trim() || undefined },
      });
      setRequestFor(null);
      setRequestQty(1);
      setRequestNote('');
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  /** Returns 'reserved' when the server refused: the caller shows the override dialog. */
  const doFulfill = async (requestId: string, receivedByName?: string, overrideReserved = false): Promise<'done' | 'reserved'> => {
    setError('');
    try {
      await api(`/inventory/requests/${requestId}/fulfill`, {
        method: 'POST',
        body: {
          receivedByName: receivedByName?.trim() || undefined,
          overrideReserved: overrideReserved || undefined,
        },
      });
    } catch (e) {
      const info = reservedBlockFrom(e);
      if (!info) throw e;
      setReserveWarn({ requestId, receivedByName: receivedByName?.trim() || undefined, info });
      return 'reserved';
    }
    toast('Handed over — stock deducted');
    load();
    return 'done';
  };

  const openHandOver = (r: PendingRequest) => {
    setHandOverFor(r);
    setHandOverName('');
    setHandOverError('');
  };

  const doHandOver = async () => {
    if (!handOverFor) return;
    setHandOverBusy(true);
    setHandOverError('');
    try {
      const outcome = await doFulfill(handOverFor.id, handOverName);
      if (outcome === 'done' || outcome === 'reserved') setHandOverFor(null);
    } catch (e) {
      setHandOverError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setHandOverBusy(false);
    }
  };

  /** Mixed sourcing — give out the lines already on the shelf, buy the rest. */
  const doIssueAvailable = async (requestId: string) => {
    setError('');
    try {
      await api(`/inventory/requests/${requestId}/issue-available`, { method: 'POST' });
      toast('In-stock items issued — the rest stays in the buying queue');
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const doWithdraw = async (requestId: string) => {
    setError('');
    try {
      await api(`/inventory/requests/${requestId}/withdraw`, { method: 'POST' });
      toast('Request withdrawn');
      setWithdrawFor(null);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      throw e;
    }
  };

  const doConfirmReceipt = async (requestId: string) => {
    setError('');
    try {
      await api(`/inventory/requests/${requestId}/confirm-receipt`, { method: 'POST' });
      toast('Thanks — collection confirmed');
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const openEdit = (r: MyRequest) => {
    setEditFor(r);
    setEditDraft((r.supplyRequest?.lines ?? []).map((l) => ({ itemId: l.itemId, quantity: l.quantity })));
    setEditError('');
  };

  const doSaveEdit = async () => {
    if (!editFor) return;
    setEditBusy(true);
    setEditError('');
    try {
      await api(`/inventory/requests/${editFor.id}/lines`, { method: 'PATCH', body: { items: editDraft } });
      toast('Request updated — the approver sees the new items');
      setEditFor(null);
      load();
    } catch (e) {
      setEditError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setEditBusy(false);
    }
  };

  const openBuy = (r: PendingRequest) => {
    setBuyFor(r);
    setBuyForm({ date: dayInput(0), note: '' });
    setBuyError('');
  };

  const doBuy = async () => {
    if (!buyFor) return;
    setBuyBusy(true);
    setBuyError('');
    try {
      await api(`/inventory/requests/${buyFor.id}/purchasing`, {
        method: 'POST',
        body: {
          expectedReadyOn: new Date(`${buyForm.date}T09:00:00`).toISOString(),
          note: buyForm.note.trim() || undefined,
        },
      });
      toast('Buying stage saved — the requester was told the collection day');
      setBuyFor(null);
      load();
    } catch (e) {
      setBuyError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBuyBusy(false);
    }
  };

  const doReady = async (requestId: string) => {
    setError('');
    try {
      await api(`/inventory/requests/${requestId}/ready`, { method: 'POST' });
      toast('Marked ready — the requester was told to collect');
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const doAdminCancel = async (requestId: string, reason?: string) => {
    setError('');
    try {
      await api(`/inventory/requests/${requestId}/admin-cancel`, { method: 'POST', body: { reason } });
      setCancelFor(null);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      throw e; // ConfirmDialog keeps itself open and shows the error inside
    }
  };

  const doRejectFulfill = async (requestId: string, reason?: string) => {
    setError('');
    try {
      await api(`/inventory/requests/${requestId}/reject`, { method: 'POST', body: { reason } });
      setRejectFor(null);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      throw e; // ConfirmDialog keeps itself open and shows the error inside
    }
  };

  const doRestock = async () => {
    if (!restock.itemId || restock.quantity <= 0) return;
    setBusy(true);
    setError('');
    try {
      await api('/inventory/restock', {
        method: 'POST',
        body: {
          itemId: restock.itemId,
          quantity: Number(restock.quantity),
          reference: restock.reference.trim() || undefined,
          unitPrice: restock.unitPrice !== '' ? Number(restock.unitPrice) : undefined,
          supplierId: restock.supplierId || undefined,
          accountId: restock.accountId || undefined,
        },
      });
      setRestock({ itemId: '', quantity: 1, reference: '', unitPrice: '', supplierId: '', accountId: '' });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  /** Pre-fill the restock form from a low-stock suggestion (jumps to the Restock sub-tab). */
  const suggestRestock = (i: Item) => {
    setRestock({ itemId: i.id, quantity: Math.max(i.minStock * 3 - freeOf(i), i.minStock), reference: `Restock suggestion — ${i.code}`, unitPrice: i.lastUnitPrice != null ? String(i.lastUnitPrice) : '', supplierId: '', accountId: '' });
    setMgmtTab('restock');
  };

  const alertNow = async () => {
    setAlertBusy(true);
    try {
      const sent = await api<number>('/inventory/low-stock/alert', { method: 'POST' });
      setAlertMsg(sent > 0 ? `${sent} low-stock alert(s) sent to Administration.` : 'No items below threshold right now.');
    } catch (e) {
      setAlertMsg(e instanceof Error ? e.message : 'Failed');
    } finally {
      setAlertBusy(false);
    }
  };

  const saveItem = async () => {
    if (!itemForm?.name?.trim()) return;
    setBusy(true);
    setError('');
    try {
      if (editingItem) {
        await api(`/inventory/items/${editingItem.id}`, {
          method: 'PATCH',
          body: {
            name: itemForm.name, category: itemForm.category, unit: itemForm.unit,
            minStock: Number(itemForm.minStock) || 0,
            ...(itemForm.reorderLevel != null ? { reorderLevel: Number(itemForm.reorderLevel) } : { reorderLevel: null }),
            description: itemForm.description || undefined,
          },
        });
      } else {
        await api('/inventory/items', {
          method: 'POST',
          body: {
            name: itemForm.name, category: itemForm.category, unit: itemForm.unit,
            balance: Number(itemForm.balance) || 0, minStock: Number(itemForm.minStock) || 0,
            ...(itemForm.reorderLevel != null ? { reorderLevel: Number(itemForm.reorderLevel) } : {}),
            description: itemForm.description || undefined,
          },
        });
      }
      setItemForm(null);
      setEditingItem(null);
      toast(editingItem ? 'Item updated' : 'Item created');
      load();
    } catch (e) {
      // rethrow — ConfirmDialog keeps the dialog open and shows this inside
      throw new Error(e instanceof Error ? e.message : 'Failed to save item');
    } finally {
      setBusy(false);
    }
  };

  const cartLines = Object.entries(cart).filter(([, q]) => q > 0);
  // lines asking for more than the shelf can free up — the warning shows what
  // is reserved instead of the raw balance
  const shortLines = cartLines
    .map(([id, q]) => ({ item: items.find((i) => i.id === id), q }))
    .filter((l) => l.item && l.q > freeOf(l.item));
  const lowCount = items.filter((i) => i.low).length;

  // items-master search + pagination (Management → Items)
  const filteredItems = items.filter((i) => {
    const q = itemQuery.trim().toLowerCase();
    if (!q) return true;
    return i.code.toLowerCase().includes(q) || i.name.toLowerCase().includes(q) || i.category.toLowerCase().includes(q);
  });
  const itemPageCount = Math.max(1, Math.ceil(filteredItems.length / ITEMS_PER_PAGE));
  const itemPageSafe = Math.min(itemPage, itemPageCount);
  const pagedItems = filteredItems.slice((itemPageSafe - 1) * ITEMS_PER_PAGE, itemPageSafe * ITEMS_PER_PAGE);

  /** Ledger rows after the modal's type + date filters. */
  const filteredHistory = history.filter((t) => {
    if (ledgerFilter === 'IN' && t.quantity < 0) return false;
    if (ledgerFilter === 'OUT' && t.quantity >= 0) return false;
    if (ledgerFrom && new Date(t.createdAt) < new Date(`${ledgerFrom}T00:00:00`)) return false;
    if (ledgerTo && new Date(t.createdAt) > new Date(`${ledgerTo}T23:59:59.999`)) return false;
    return true;
  });
  const filterActive = ledgerFilter !== 'ALL' || ledgerFrom !== '' || ledgerTo !== '';

  const TABS: { key: Tab; label: string }[] = [
    { key: 'catalog', label: 'Item Catalog' },
    ...(canManage ? [{ key: 'management' as Tab, label: `Management${lowCount > 0 ? ` (${lowCount} low)` : ''}` }] : []),
    ...(canManage ? [{ key: 'purchases' as Tab, label: 'Purchases' }] : []),
  ];

  return (
    <div>
      <PageHeader
        title="Inventory / Store"
        subtitle="Office supplies catalog — request items, Administration fulfills from stock (Plan §12)"
        actions={
          <div className="flex gap-2">
            {cartLines.length > 0 && (
              <Button variant="ghost" onClick={() => setShowCart(!showCart)}>
                <NavGlyph name="cart" className="w-4 h-4 inline align-[-2px]" /> Cart ({cartLines.length}) — Review
              </Button>
            )}
            {canManage && (
              <Button
                onClick={() => {
                  setEditingItem(null);
                  setItemForm({ name: '', category: 'STATIONERY', unit: 'pcs', balance: 0, minStock: 0, description: '' });
                }}
              >
                + New Item
              </Button>
            )}
          </div>
        }
      />

      <div className="flex gap-1 border-b border-gray-200 mb-4">
        {TABS.map((t) => (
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

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* ============ Tab: Catalog (everyone) ============ */}
      {tab === 'catalog' && (
        <>

          {/* The catalog is the only way to raise an OSR, so say what to do when
              the item is missing instead of leaving the requester stuck. */}
          <div className="mb-4 rounded-lg border border-blue-100 bg-blue-50/70 px-3 py-2 text-xs text-blue-900">
            <b>Item not in the catalog?</b> This list holds only what Administration already stocks. If an
            everyday supply is missing, ask Administration to add it from <b>Inventory → + New Item</b> (name,
            unit, opening stock), then request it here. To buy something new, raise a{' '}
            <Link to="/procurement" className="font-medium underline hover:text-blue-700">
              Procurement → New Purchase Request
            </Link>{' '}
            with its description, quantity and estimated price — it enters stock once the purchase is received.
          </div>

          <div className="flex justify-end mb-3">
            <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-sm">
              <button
                className={`px-3 py-1.5 ${view === 'table' ? 'bg-yellow-50 text-yellow-800 font-medium' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                onClick={() => setViewPersist('table')}
              >
                <NavGlyph name="table" className="w-3.5 h-3.5 inline align-[-2px]" /> Table
              </button>
              <button
                className={`px-3 py-1.5 border-l border-gray-200 ${view === 'grid' ? 'bg-yellow-50 text-yellow-800 font-medium' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                onClick={() => setViewPersist('grid')}
              >
                <NavGlyph name="grid" className="w-3.5 h-3.5 inline align-[-2px]" /> Grid
              </button>
            </div>
          </div>

          {view === 'table' && (
          <Card className="mb-5">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                  <th className="px-4 py-3 font-medium">Code</th>
                  <th className="px-4 py-3 font-medium">Item</th>
                  <th className="px-4 py-3 font-medium">Category</th>
                  <th className="px-4 py-3 font-medium">In stock</th>
                  <th className="px-4 py-3 font-medium text-center">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {items.length === 0 && <tr><td colSpan={5}><Empty label="No inventory items yet" /></td></tr>}
                {items.map((i) => (
                  <tr key={i.id} className="hover:bg-gray-50">
                    <td className="px-4 py-3 font-mono text-xs text-gray-500">{i.code}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        {i.imageStoredName ? (
                          <TicketImg
                            path={itemImagePath(i)}
                            alt={i.name}
                            title="Click to preview"
                            className="w-9 h-9 rounded object-cover flex-shrink-0 cursor-zoom-in hover:ring-2 hover:ring-yellow-400"
                            onClick={() => setPreviewFor(i)}
                          />
                        ) : (
                          <div className="w-9 h-9 rounded bg-gray-100 flex items-center justify-center text-gray-300 flex-shrink-0"><NavGlyph name="box" className="w-4 h-4" /></div>
                        )}
                        <div>
                          {i.name}
                          {i.description && <div className="text-xs text-gray-400">{i.description}</div>}
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-500">{i.category}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <div
                          className="w-24 h-2 bg-gray-200 rounded-full overflow-hidden flex-shrink-0"
                          title={`${freeOf(i)} ${i.unit} free (${i.balance} on shelf${i.reserved ? `, ${i.reserved} reserved` : ''}) / min ${i.minStock} — 100% ≈ 3× threshold`}
                        >
                          <div
                            className={`h-full ${i.out ? 'bg-red-500' : i.low ? 'bg-yellow-500' : 'bg-green-500'}`}
                            style={{ width: `${stockPct(i)}%` }}
                          />
                        </div>
                        {i.out ? (
                          <Badge color="red">OUT</Badge>
                        ) : i.low ? (
                          <Badge color="yellow">LOW · {freeOf(i)} {i.unit} free</Badge>
                        ) : (
                          <span className="font-medium text-sm">{freeOf(i)} <span className="text-gray-400 text-xs">{i.unit}{i.reserved ? ` · ${i.balance} on shelf` : ''}</span></span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-center whitespace-nowrap">
                      <button
                        className="text-blue-600 hover:underline mr-3 disabled:text-gray-300 disabled:no-underline"
                        disabled={i.out}
                        onClick={() => {
                          if (cart[i.id]) {
                            setCart({ ...cart, [i.id]: cart[i.id] + 1 });
                          } else {
                            setCart({ ...cart, [i.id]: 1 });
                            setShowCart(true);
                          }
                        }}
                      >
                        {cart[i.id] ? `In cart (${cart[i.id]}) +` : '+ Request'}
                      </button>
                      {canManage && (
                        <>
                          <button
                            className="text-gray-500 hover:underline mr-3"
                            title="Issue stock to a fixed asset (spend entry can also do this)"
                            onClick={() => void openIssue(i)}
                          >
                            Issue
                          </button>
                          <button className="text-gray-500 hover:underline" title="Stock ledger — who issued/received, when, what" onClick={() => openHistory(i)}>Ledger</button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          )}

          {view === 'grid' && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4 mb-5">
              {items.length === 0 && <div className="col-span-full"><Empty label="No inventory items yet" /></div>}
              {items.map((i) => (
                <Card key={i.id} className={`p-3 flex flex-col ${i.isActive ? '' : 'opacity-50'}`}>
                  <div className="relative mb-2">
                    {i.imageStoredName ? (
                      <TicketImg
                        path={itemImagePath(i)}
                        alt={i.name}
                        title="Click to preview"
                        className="w-full h-36 object-cover rounded-lg cursor-zoom-in hover:ring-2 hover:ring-yellow-400"
                        onClick={() => setPreviewFor(i)}
                      />
                    ) : (
                      <div className="w-full h-36 rounded-lg bg-gray-100 flex items-center justify-center text-gray-300"><NavGlyph name="box" className="w-10 h-10" /></div>
                    )}
                    {i.out ? (
                      <span className="absolute top-2 right-2"><Badge color="red">OUT</Badge></span>
                    ) : i.low ? (
                      <span className="absolute top-2 right-2"><Badge color="yellow">LOW</Badge></span>
                    ) : null}
                  </div>
                  <div className="text-xs font-mono text-gray-400">{i.code} · {i.category}</div>
                  <div className="font-medium leading-snug">{i.name}</div>
                  {i.description && <div className="text-xs text-gray-400 mb-2">{i.description}</div>}
                  <div className="mt-auto pt-2">
                    <div className="flex items-center gap-2 mb-2">
                      <div
                        className="w-full h-2 bg-gray-200 rounded-full overflow-hidden"
                        title={`${i.balance} ${i.unit} / min ${i.minStock} — 100% ≈ 3× threshold`}
                      >
                        <div
                          className={`h-full ${i.out ? 'bg-red-500' : i.low ? 'bg-yellow-500' : 'bg-green-500'}`}
                          style={{ width: `${stockPct(i)}%` }}
                        />
                      </div>
                      <span className="text-xs whitespace-nowrap">{freeOf(i)}{i.reserved ? `/${i.balance}` : ''} {i.unit}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <button
                        className={`inline-flex items-center gap-1 text-sm font-medium rounded-lg px-2 py-1 -ml-2 transition-colors ${i.out ? 'text-gray-300 cursor-not-allowed' : cart[i.id] ? 'text-blue-700 bg-blue-50' : 'text-blue-600 hover:bg-blue-50'}`}
                        disabled={i.out}
                        title={i.out ? 'Out of stock' : cart[i.id] ? `In cart (${cart[i.id]}) — open the cart to submit` : 'Request this item'}
                        onClick={() => {
                          if (cart[i.id]) {
                            setCart({ ...cart, [i.id]: cart[i.id] + 1 });
                          } else {
                            setCart({ ...cart, [i.id]: 1 });
                            setShowCart(true);
                          }
                        }}
                      >
                        {cart[i.id] ? (
                  <NavGlyph name="cart" className="w-4 h-4" />
                ) : (
                  <NavGlyph name="plus" className="w-4 h-4" />
                )}
                        {cart[i.id] ? `In cart (${cart[i.id]})` : 'Request'}
                      </button>
                      {canManage && (
                        <button
                          className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded-lg px-2 py-1 transition-colors"
                          title="Stock ledger — who issued/received, when, what"
                          onClick={() => openHistory(i)}
                        >
                          <NavGlyph name="history" className="w-4 h-4 inline align-[-2px]" /> Ledger
                        </button>
                      )}
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}

          <Card>
            <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase tracking-wide px-5 pt-5">My supply requests</h2>
            {!canReadOwn ? (
              <div className="px-5 pb-5 text-xs text-amber-600">
                Your own supply requests need the <b>requests.read.own</b> permission — ask an administrator
                to grant it to see this list.
              </div>
            ) : mine.length === 0 ? (
              <Empty label="No supply requests yet" />
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                    <th className="px-4 py-3 font-medium">Doc No.</th>
                    <th className="px-4 py-3 font-medium">Items</th>
                    <th className="px-4 py-3 font-medium text-center">Status</th>
                    <th className="px-4 py-3 font-medium">Created</th>
                    <th className="px-4 py-3 font-medium text-center"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {mine.map((r) => (
                    <tr key={r.id} className="hover:bg-gray-50">
                      <td className="px-4 py-3 font-medium">
                        <Link to={`/requests/${r.id}`} className="text-blue-600 hover:underline">{r.docNumber}</Link>
                      </td>
                      <td className="px-4 py-3 text-gray-600">
                        {r.supplyRequest?.lines.map((l) => `${l.item?.name ?? '?'} ×${l.quantity}`).join(', ')}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <Badge color={STATUS_COLORS[r.supplyRequest?.status ?? r.status] ?? 'gray'}>
                          {r.supplyRequest?.status === 'PENDING' && r.status === 'PENDING_APPROVAL'
                            ? 'Awaiting approval'
                            : SUPPLY_STAGE_LABEL[r.supplyRequest?.status ?? ''] ?? r.supplyRequest?.status ?? r.status}
                        </Badge>
                        {r.supplyRequest?.status === 'PURCHASING' && r.supplyRequest.expectedReadyOn && (
                          <div className="text-[11px] text-gray-500 mt-1">collect {fmtDate(r.supplyRequest.expectedReadyOn)}</div>
                        )}
                        {r.supplyRequest?.status === 'READY_FOR_PICKUP' && (
                          <div className="text-[11px] text-green-700 mt-1">waiting at the store</div>
                        )}
                        {r.supplyRequest?.purchaseNote && r.supplyRequest.status !== 'PENDING' && (
                          <div className="text-[11px] text-gray-500 mt-1">{r.supplyRequest.purchaseNote}</div>
                        )}
                        {r.supplyRequest?.receivedConfirmedAt ? (
                          <div className="text-[11px] text-green-700 mt-1"><NavGlyph name="checkCircle" className="w-3.5 h-3.5" /> you confirmed collection</div>
                        ) : r.supplyRequest?.receivedByName ? (
                          <div className="text-[11px] text-gray-500 mt-1">collected by {r.supplyRequest.receivedByName}</div>
                        ) : r.supplyRequest?.handedOverByName ? (
                          <div className="text-[11px] text-gray-500 mt-1">handed over by {r.supplyRequest.handedOverByName} — confirm you got it</div>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-gray-500">{fmtDate(r.createdAt)}</td>
                      <td className="px-4 py-3 text-center space-x-2 whitespace-nowrap">
                        {r.status === 'PENDING_APPROVAL' && (
                          <>
                            <Button variant="ghost" onClick={() => openEdit(r)}>Edit</Button>
                            <Button variant="ghost" onClick={() => setWithdrawFor(r)}>Withdraw</Button>
                          </>
                        )}
                        {['PARTIAL', 'FULFILLED'].includes(r.supplyRequest?.status ?? '') &&
                          !r.supplyRequest?.receivedConfirmedAt && (
                          <Button variant="ghost" onClick={() => void doConfirmReceipt(r.id)}>I got these</Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}

      {/* ============ Tab: Management (sub-tabs) ============ */}
      {tab === 'management' && canManage && (
        <>
          {/* management sub-tab bar — one concern per tab (screenshot request) */}
          <div className="flex flex-wrap gap-1.5 mb-4">
            {([
              ['queue', 'To issue', ` (${pending.length})`, 'clipboard' as const],
              ['restock', 'Restock (stock IN)', '', 'inbox' as const],
              ['alerts', 'Low stock', lowCount > 0 ? ` (${lowCount})` : '', 'bell' as const],
              ['reorder', 'Reorder', reorder.length > 0 ? ` (${reorder.length})` : '', 'refresh' as const],
              ['items', 'Items', '', 'folder' as const],
              ['usage', 'Usage', '', 'barChart' as const],
            ] as [MgmtTab, string, string, NavIconName][]).map(([k, label, suffix, icon]) => (
              <button
                key={k}
                className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm rounded-full border transition-colors ${
                  mgmtTab === k
                    ? 'bg-yellow-600 border-yellow-600 text-white shadow-sm'
                    : 'bg-white border-gray-200 text-gray-600 hover:border-yellow-400 hover:text-yellow-800'
                }`}
                onClick={() => setMgmtTab(k)}
              >
                <NavGlyph name={icon} className="w-3.5 h-3.5 shrink-0" />
                <span>{label}{suffix}</span>
              </button>
            ))}
          </div>

          {/* ---- sub-tab: fulfillment queue ---- */}
          {mgmtTab === 'queue' && (
          <Card className="mb-5 p-5">
            <h2 className="font-semibold text-gray-800 mb-1 text-sm uppercase tracking-wide">
              Supply requests in progress ({pending.length})
            </h2>
            <p className="text-xs text-gray-400 mb-3">
              Approved → buying (pick the collection day the requester sees) → ready for pickup → hand over.
              Stock is deducted only when you hand the items over; short lines are marked OUT-OF-STOCK and can be retried after restock.
            </p>
            {pending.length === 0 ? (
              <Empty label="No requests waiting — all caught up" />
            ) : (
              <div className="space-y-3">
                {pending.map((r) => (
                  <div key={r.id} className="border border-gray-200 rounded-lg p-3">
                    <div className="flex flex-wrap items-center gap-2 mb-2">
                      <Link to={`/requests/${r.id}`} className="font-medium text-blue-600 hover:underline">{r.docNumber}</Link>
                      <Badge color={STATUS_COLORS[r.supplyRequest?.status ?? ''] ?? 'gray'}>
                        {SUPPLY_STAGE_LABEL[r.supplyRequest?.status ?? ''] ?? r.supplyRequest?.status}
                      </Badge>
                      <span className="text-sm">{r.requester?.fullName}</span>
                      <span className="text-xs text-gray-400">{r.department?.name}</span>
                      <span className="text-xs text-gray-400">{fmtDateTime(r.createdAt)}</span>
                    </div>
                    <table className="w-full text-sm mb-2">
                      <tbody className="divide-y divide-gray-100">
                        {r.supplyRequest?.lines.map((l) => {
                          // free stock for THIS request: balance minus other requests' promises
                          const free = freeOf(l.item);
                          return (
                          <tr key={l.id}>
                            <td className="py-1">{l.item.code} — {l.item.name}</td>
                            <td className="py-1 text-right">×{l.quantity} {l.item.unit}</td>
                            <td className={`py-1 text-right ${l.quantity > free ? 'text-red-600' : 'text-green-700'}`}>
                              {l.quantity > free
                                ? `only ${free} free${l.item.reserved ? ` (${l.item.balance} on shelf · ${l.item.reserved} reserved)` : ''}`
                                : `${free} free${l.item.reserved ? ` (${l.item.reserved} reserved)` : ''}`}
                            </td>
                            <td className="py-1 text-right text-xs">
                              {l.status === 'FULFILLED'
                                ? <span className="text-green-700">issued {l.fulfilledQty}/{l.quantity}</span>
                                : l.status === 'OUT_OF_STOCK'
                                  ? <span className="text-red-600">out of stock — retry</span>
                                  : <span className="text-gray-400">{l.quantity <= free ? 'in stock — can issue now' : 'needs purchase'}</span>}
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {r.supplyRequest?.note && <div className="text-xs text-gray-500 mb-2">Note: {r.supplyRequest.note}</div>}
                    {r.supplyRequest?.expectedReadyOn && (
                      <div className="text-xs text-gray-500 mb-2">
                        Expected ready: <b>{fmtDate(r.supplyRequest.expectedReadyOn)}</b>
                        {r.supplyRequest.purchaseNote ? ` · ${r.supplyRequest.purchaseNote}` : ''}
                      </div>
                    )}
                    {(() => {
                      // OSR → PR → PO → GRN chain: what we bought for this request
                      const links = r.supplyRequest?.purchaseRequests ?? [];
                      if (links.length === 0) return null;
                      return (
                        <div className="text-xs text-gray-500 mb-2 space-y-0.5">
                          {links.map((p, idx) => (
                            <div key={`${p.request.docNumber}-${idx}`}>
                              Bought via <b>{p.request.docNumber}</b>
                              {p.purchaseOrders.length > 0 && ` → ${p.purchaseOrders.map((po) => {
                                const grns = po.goodsReceipts.map((g) => g.grnNumber).join(', ');
                                return `${po.poNumber}${grns ? ` (${grns})` : ''}`;
                              }).join(' · ')}`}
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                    <div className="flex flex-wrap gap-2">
                      {['PENDING', 'PURCHASING', 'PARTIAL'].includes(r.supplyRequest?.status ?? '') && (
                        <Button variant="ghost" onClick={() => openBuy(r)}>
                <NavGlyph name="cart" className="w-4 h-4" /> Buying — set collection day
              </Button>
                      )}
                      {['PENDING', 'PURCHASING', 'PARTIAL'].includes(r.supplyRequest?.status ?? '') && (
                        <Button variant="ghost" onClick={() => void doReady(r.id)}>
                <NavGlyph name="checkCircle" className="w-4 h-4" /> Ready for pickup
              </Button>
                      )}
                      {/* mixed sourcing: only when something actually has to be bought —
                          an all-in-stock basket goes through the hand-over record instead */}
                      {['PENDING', 'PURCHASING', 'PARTIAL'].includes(r.supplyRequest?.status ?? '') &&
                        (() => {
                          const open = (r.supplyRequest?.lines ?? []).filter((l) => l.status !== 'FULFILLED');
                          const issuable = open.filter((l) => l.quantity <= freeOf(l.item));
                          // nothing to give out → wait; everything to give out → hand over
                          return issuable.length > 0 && issuable.length < open.length;
                        })() && (
                        <Button variant="ghost" onClick={() => void doIssueAvailable(r.id)}>
                <NavGlyph name="box" className="w-4 h-4" /> Issue in-stock items now
              </Button>
                      )}
                      {['READY_FOR_PICKUP', 'PARTIAL'].includes(r.supplyRequest?.status ?? '') && (
                        <Button onClick={() => openHandOver(r)}>
                <NavGlyph name="box" className="w-4 h-4" /> Hand over (issue stock)
              </Button>
                      )}
                      {['PENDING', 'PURCHASING'].includes(r.supplyRequest?.status ?? '') && (
                        <Button variant="danger" onClick={() => setRejectFor(r)}>Cannot fulfill</Button>
                      )}
                      {['PENDING', 'PURCHASING', 'READY_FOR_PICKUP', 'PARTIAL'].includes(r.supplyRequest?.status ?? '') && (
                        <Button variant="ghost" onClick={() => setCancelFor(r)}>
                <NavGlyph name="x" className="w-4 h-4" /> Cancel request
              </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
          )}

          {/* ---- sub-tab: restock form ---- */}
          {mgmtTab === 'restock' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 mb-5">
            <Card className="p-5">
              <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase tracking-wide">Restock (stock IN)</h2>
              <div className="space-y-3">
                <Select value={restock.itemId} onChange={(e) => setRestock({ ...restock, itemId: e.target.value })}>
                  <option value="">— Item —</option>
                  {items.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.code} — {i.name} ({freeOf(i)} free{i.reserved ? ` of ${i.balance}` : ''} {i.unit}{i.lastUnitPrice != null ? ` · last @${fmtMoney(Number(i.lastUnitPrice))}` : ''})
                    </option>
                  ))}
                </Select>
                <div className="flex gap-3">
                  <div className="flex-1">
                    <NumberField min={1} integer placeholder="Quantity" value={restock.quantity} onChange={(quantity) => setRestock({ ...restock, quantity })} />
                  </div>
                  <div className="flex-1">
                    <Input type="number" min={0} step="0.01" placeholder="Unit price (optional)" value={restock.unitPrice} onChange={(e) => setRestock({ ...restock, unitPrice: e.target.value })} />
                  </div>
                </div>
                <div className="flex gap-3">
                  <div className="flex-1">
                    <Select value={restock.supplierId} onChange={(e) => setRestock({ ...restock, supplierId: e.target.value })}>
                      <option value="">— Supplier (optional) —</option>
                      {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}{s.phone ? ` · ${s.phone}` : ''}</option>)}
                    </Select>
                  </div>
                  <div className="flex-1">
                    <Input placeholder="Reference (PO / invoice / donor)" value={restock.reference} onChange={(e) => setRestock({ ...restock, reference: e.target.value })} />
                  </div>
                </div>
                <Select value={restock.accountId} onChange={(e) => setRestock({ ...restock, accountId: e.target.value })}>
                  <option value="">— Budget account (optional) —</option>
                  {accounts.map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} · ${a.name}` : a.name}</option>)}
                </Select>
                <p className="text-xs text-gray-400">Unit price, supplier and budget account are recorded on each PURCHASE entry — the account is what makes the purchase count in the month's budget.</p>
                <Button onClick={doRestock} disabled={!restock.itemId || restock.quantity <= 0 || busy}>+ Add stock</Button>
              </div>
            </Card>

            <Card className="p-5">
              <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase tracking-wide">Quick tips</h2>
              <ul className="text-sm text-gray-500 space-y-2 list-disc pl-4">
                <li>Pick an item — the dropdown shows current balance and last paid price.</li>
                <li>Unit price + supplier feed the <b>Purchases</b> report and reorder cost estimates.</li>
                <li>Low-stock and reorder rows elsewhere have a <b>Fill restock</b> link that pre-fills this form.</li>
                <li>Every restock lands in the item's <b>Ledger</b> with who/when/what.</li>
              </ul>
            </Card>
          </div>
          )}

          {/* ---- sub-tab: low stock alerts ---- */}
          {mgmtTab === 'alerts' && (
          <Card className="p-5">
              <div className="flex items-center justify-between mb-3">
                <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Low stock alerts</h2>
                <button className="text-xs text-blue-600 hover:underline" disabled={alertBusy} onClick={alertNow}>
                  {alertBusy ? 'Checking…' : (<><NavGlyph name="bell" className="w-3.5 h-3.5 inline align-[-2px]" /> Check now</>)}
                </button>
              </div>
              {alertMsg && <div className="text-xs text-green-700 mb-2">{alertMsg}</div>}
              {lowCount === 0 ? (
                <div className="text-sm text-green-700"><NavGlyph name="checkCircle" className="w-4 h-4" /> All items above threshold</div>
              ) : (
                <ul className="space-y-2">
                  {items.filter((i) => i.low).map((i) => (
                    <li key={i.id} className="flex items-center justify-between gap-2 text-sm">
                      <span className="truncate">{i.code} — {i.name}</span>
                      <span className="flex items-center gap-2 flex-shrink-0">
                        <Badge color={i.out ? 'red' : 'yellow'}>{freeOf(i)} free / min {i.minStock} {i.unit}</Badge>
                        <button
                          className="text-xs text-blue-600 hover:underline whitespace-nowrap"
                          title="Pre-fill the restock form with a suggested quantity (≈ 3× threshold minus current balance)"
                          onClick={() => suggestRestock(i)}
                        >
                          Restock ×{Math.max(i.minStock * 3 - freeOf(i), i.minStock)}
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-gray-400 mt-3">Administration is notified automatically (LOW_STOCK) once a day at 08:00 — “Check now” runs the pass immediately.</p>
          </Card>
          )}

          {/* ---- sub-tab: auto-reorder suggestions ---- */}
          {mgmtTab === 'reorder' && (
          <Card className="p-5">
              <div className="flex items-center justify-between mb-2">
                <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Auto-reorder suggestions</h2>
                <span className="text-xs text-gray-400">free stock (balance − reserved) ≤ reorder level (≈3× threshold when unset) · Purchasing is notified daily at 08:00</span>
              </div>
              {reorder.length === 0 ? (
                <p className="text-sm text-gray-400">Nothing to reorder — every item is above its reorder level. ✓</p>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {reorder.map((r) => (
                    <li key={r.itemId} className="flex items-center justify-between gap-2 py-2 text-sm">
                      <span className="truncate">
                        <span className="font-medium text-gray-700">{r.code} — {r.name}</span>
                        <span className="text-xs text-gray-400 ml-2">
                          {r.available} {r.unit} free{r.reserved > 0 ? ` (${r.balance} on shelf · ${r.reserved} reserved)` : ''} · target {r.reorderLevel ?? `≈${r.threshold * 3}`} {r.unit}
                        </span>
                      </span>
                      <span className="flex items-center gap-2 flex-shrink-0">
                        {r.estimatedCost !== null && <span className="text-xs text-gray-500">≈ {fmtMoney(r.estimatedCost)}</span>}
                        <Badge color="yellow">order {r.suggestedQty} {r.unit}</Badge>
                        <button
                          className="text-xs text-blue-600 hover:underline whitespace-nowrap"
                          title="Pre-fill the restock form with the suggested quantity"
                          onClick={() => {
                            setRestock({ itemId: r.itemId, quantity: r.suggestedQty, reference: `Reorder suggestion — ${r.code}`, unitPrice: r.lastUnitPrice != null ? String(r.lastUnitPrice) : '', supplierId: '', accountId: '' });
                            setMgmtTab('restock');
                          }}
                        >
                          Fill restock
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
          </Card>
          )}

          {/* ---- sub-tab: items master (search + pagination) ---- */}
          {mgmtTab === 'items' && (
          <Card className="p-4">
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <Input
                className="!w-64"
                placeholder="Search code, name, category…"
                value={itemQuery}
                onChange={(e) => { setItemQuery(e.target.value); setItemPage(1); }}
              />
              <span className="text-xs text-gray-400 ml-auto">{filteredItems.length} item{filteredItems.length === 1 ? '' : 's'}</span>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                  <th className="px-4 py-3 font-medium">Code</th>
                  <th className="px-4 py-3 font-medium">Item</th>
                  <th className="px-4 py-3 font-medium">Unit</th>
                  <th className="px-4 py-3 font-medium">Balance</th>
                  <th className="px-4 py-3 font-medium">Min</th>
                  <th className="px-4 py-3 font-medium text-center">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {pagedItems.map((i) => (
                  <tr key={i.id} className={`hover:bg-gray-50 ${i.isActive ? '' : 'opacity-50'}`}>
                    <td className="px-4 py-3 font-mono text-xs text-gray-500">{i.code}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        {i.imageStoredName ? (
                          <TicketImg
                            path={itemImagePath(i)}
                            alt={i.name}
                            title="Click to preview"
                            className="w-9 h-9 rounded object-cover flex-shrink-0 cursor-zoom-in hover:ring-2 hover:ring-yellow-400"
                            onClick={() => setPreviewFor(i)}
                          />
                        ) : (
                          <div className="w-9 h-9 rounded bg-gray-100 flex items-center justify-center text-gray-300 flex-shrink-0"><NavGlyph name="box" className="w-4 h-4" /></div>
                        )}
                        <span>{i.name}{!i.isActive && ' (inactive)'}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-500">{i.unit}</td>
                    <td className="px-4 py-3">{i.balance}</td>
                    <td className="px-4 py-3 text-gray-500">{i.minStock}</td>
                    <td className="px-4 py-3 text-center whitespace-nowrap">
                      <RowMenu
                        label={`Actions for ${i.name}`}
                        items={[
                          { label: 'Photo', onClick: () => openImageModal(i) },
                          { label: 'Edit item', onClick: () => { setEditingItem(i); setItemForm({ ...i }); } },
                          { label: 'Stock ledger', onClick: () => openHistory(i) },
                          { label: 'Delete item', danger: true, onClick: () => setDeletingItem(i) },
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {filteredItems.length === 0 && <p className="text-sm text-gray-400 p-4">No items match “{itemQuery}”.</p>}
            {/* pagination */}
            {itemPageCount > 1 && (
              <div className="flex items-center justify-between border-t border-gray-100 px-4 py-3">
                <span className="text-xs text-gray-400">
                  Page {itemPageSafe} of {itemPageCount} — showing {pagedItems.length} of {filteredItems.length}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    className="px-2 py-1 rounded border border-gray-200 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
                    disabled={itemPageSafe <= 1}
                    onClick={() => setItemPage(itemPageSafe - 1)}
                  >
                    ← Prev
                  </button>
                  {Array.from({ length: itemPageCount }, (_, n) => n + 1)
                    .filter((n) => n === 1 || n === itemPageCount || Math.abs(n - itemPageSafe) <= 1)
                    .map((n, idx, arr) => (
                      <span key={n} className="flex items-center">
                        {idx > 0 && arr[idx - 1] !== n - 1 && <span className="px-1 text-gray-300">…</span>}
                        <button
                          className={`w-8 h-8 rounded text-sm ${n === itemPageSafe ? 'bg-yellow-600 text-white font-medium' : 'text-gray-600 hover:bg-gray-50'}`}
                          onClick={() => setItemPage(n)}
                        >
                          {n}
                        </button>
                      </span>
                    ))}
                  <button
                    className="px-2 py-1 rounded border border-gray-200 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
                    disabled={itemPageSafe >= itemPageCount}
                    onClick={() => setItemPage(itemPageSafe + 1)}
                  >
                    Next →
                  </button>
                </div>
              </div>
            )}
          </Card>
          )}
        </>
      )}

      {/* ============ Tab: Purchases (Administration) ============ */}
      {tab === 'purchases' && canManage && (
        <>
          <div className="mb-4 text-sm text-gray-500 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2">
            Supplier master data has moved to its own page — <a href="/suppliers" className="text-blue-700 underline font-medium"><NavGlyph name="truck" className="w-3.5 h-3.5 inline align-[-2px]" /> Suppliers</a> (create/edit/deactivate + purchase history per supplier).
          </div>

          <Card className="mb-5 p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Purchases — {spendWindow(spendMonth).label}</h2>
              <div className="flex items-center gap-2 text-sm">
                <span title="Monthly purchase spend by item & supplier">
                  <Button variant="ghost" onClick={downloadCsv} disabled={busy}>
              <NavGlyph name="download" className="w-4 h-4" /> Purchases CSV
            </Button>
                </span>
                <span title="Every stock movement — Received/Issued with Who, When, What">
                  <Button variant="ghost" onClick={downloadLedgerCsv} disabled={busy}>
              <NavGlyph name="download" className="w-4 h-4" /> Ledger CSV
            </Button>
                </span>
                <button className="px-2 py-1 rounded hover:bg-gray-100" onClick={() => setSpendMonth((d) => new Date(d.getFullYear(), d.getMonth() - 1, 1))}>←</button>
                <button className="px-2 py-1 rounded hover:bg-gray-100 text-xs" onClick={() => setSpendMonth(new Date())}>This month</button>
                <button className="px-2 py-1 rounded hover:bg-gray-100" onClick={() => setSpendMonth((d) => new Date(d.getFullYear(), d.getMonth() + 1, 1))}>→</button>
              </div>
            </div>
            {!spending ? (
              <Empty label="Loading spending…" />
            ) : (
              <>
                <div className="text-sm mb-3">
                  Total spent: <span className="font-semibold text-gray-800">{fmtMoney(spending.total)}</span>
                  <span className="text-gray-400 text-xs ml-2">per unit prices recorded at restock</span>
                </div>

                {/* by supplier */}
                {spending.suppliers.length > 0 && (
                  <div className="mb-5">
                    <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">By supplier</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {spending.suppliers.map((s) => (
                        <div key={s.supplier} className="border border-gray-200 rounded-lg p-3">
                          <div className="font-medium text-sm truncate">{s.supplier}</div>
                          <div className="text-xs text-gray-400">{s.qty} units in</div>
                          <div className="mt-1 flex items-baseline justify-between">
                            <span className="font-semibold text-gray-800">{fmtMoney(s.cost)}</span>
                            <span className="text-xs text-gray-400">avg {s.avgUnitPrice != null ? fmtMoney(s.avgUnitPrice) : '—'}</span>
                          </div>
                          {s.noPrice && <div className="text-xs text-gray-400 mt-1"><NavGlyph name="alert" className="w-3.5 h-3.5" /> includes entries without price</div>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {spending.items.length === 0 ? (
                  <Empty label="No purchases recorded in this month" />
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                        <th className="px-2 py-2 font-medium">Item</th>
                        <th className="px-2 py-2 font-medium">Qty in</th>
                        <th className="px-2 py-2 font-medium">Avg unit</th>
                        <th className="px-2 py-2 font-medium text-right">Cost</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {spending.items.map((s) => (
                        <tr key={s.itemId}>
                          <td className="px-2 py-2">
                            <div className="font-medium">{s.code} — {s.name}</div>
                            <div className="text-xs text-gray-400">
                              {s.entries.map((e) => `${e.quantity} ${s.unit}${e.unitPrice != null ? ` @${fmtMoney(e.unitPrice)}` : ''}${e.reference ? ` (${e.reference})` : ''}${e.supplier ? ` — ${e.supplier}` : ''}`).join(' · ')}
                            </div>
                          </td>
                          <td className="px-2 py-2">{s.qty} {s.unit}</td>
                          <td className="px-2 py-2 text-gray-500">{s.avgUnitPrice != null ? fmtMoney(s.avgUnitPrice) : '—'}</td>
                          <td className="px-2 py-2 text-right font-medium">
                            {fmtMoney(s.cost)}
                            {s.noPrice && <span className="text-xs text-gray-400 ml-1" title="No unit price recorded on these entries — set the price next time">(no price)</span>}
                            {!s.noPrice && s.estimated && <span className="text-xs text-gray-400 ml-1" title="Some entries had no price and were valued at the item's latest known price">(est.)</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </>
            )}
          </Card>
        </>
      )}

      {/* ============ Tab: Management (stock master) ============ */}
      {tab === 'management' && canManage && (
        <>
          {/* stock master table */}
          <Card>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                  <th className="px-4 py-3 font-medium">Code</th>
                  <th className="px-4 py-3 font-medium">Item</th>
                  <th className="px-4 py-3 font-medium">Unit</th>
                  <th className="px-4 py-3 font-medium">Balance</th>
                  <th className="px-4 py-3 font-medium">Min</th>
                  <th className="px-4 py-3 font-medium text-center">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {items.map((i) => (
                  <tr key={i.id} className={`hover:bg-gray-50 ${i.isActive ? '' : 'opacity-50'}`}>
                    <td className="px-4 py-3 font-mono text-xs text-gray-500">{i.code}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        {i.imageStoredName ? (
                          <TicketImg
                            path={itemImagePath(i)}
                            alt={i.name}
                            title="Click to preview"
                            className="w-9 h-9 rounded object-cover flex-shrink-0 cursor-zoom-in hover:ring-2 hover:ring-yellow-400"
                            onClick={() => setPreviewFor(i)}
                          />
                        ) : (
                          <div className="w-9 h-9 rounded bg-gray-100 flex items-center justify-center text-gray-300 flex-shrink-0"><NavGlyph name="box" className="w-4 h-4" /></div>
                        )}
                        <span>{i.name}{!i.isActive && ' (inactive)'}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-gray-500">{i.unit}</td>
                    <td className="px-4 py-3">{i.balance}</td>
                    <td className="px-4 py-3 text-gray-500">{i.minStock}</td>
                    <td className="px-4 py-3 text-center whitespace-nowrap">
                      <RowMenu
                        label={`Actions for ${i.name}`}
                        items={[
                          { label: 'Photo', onClick: () => openImageModal(i) },
                          { label: 'Edit item', onClick: () => { setEditingItem(i); setItemForm({ ...i }); } },
                          { label: 'Stock ledger', onClick: () => openHistory(i) },
                          { label: 'Delete item', danger: true, onClick: () => setDeletingItem(i) },
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          {/* ---- sub-tab: usage / consumption report ---- */}
          {mgmtTab === 'usage' && (
          <Card className="mb-5 p-5">
            <div className="flex flex-wrap items-start justify-between gap-2 mb-3">
              <div>
                <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Supply consumed</h2>
                <p className="text-xs text-gray-400">
                  What left the shelf in {useMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}, per department and per item.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  type="month"
                  className="!w-40"
                  value={`${useMonth.getFullYear()}-${String(useMonth.getMonth() + 1).padStart(2, '0')}`}
                  onChange={(e) => {
                    const [y, m] = e.target.value.split('-').map(Number);
                    if (y && m) setUseMonth(new Date(y, m - 1, 1));
                  }}
                />
                <Button variant="ghost" disabled={busy} onClick={() => void downloadConsumptionCsv()}>
              <NavGlyph name="download" className="w-4 h-4" /> CSV
            </Button>
              </div>
            </div>
            {!consumption ? (
              <Empty label="No consumption data" />
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
                  <div className="border border-gray-200 rounded-lg p-3">
                    <div className="text-xs text-gray-500">Items issued</div>
                    <div className="text-lg font-semibold">{consumption.totalQty}</div>
                  </div>
                  <div className="border border-gray-200 rounded-lg p-3">
                    <div className="text-xs text-gray-500">Value</div>
                    <div className="text-lg font-semibold">{fmtMoney(consumption.totalValue)} {currency}</div>
                  </div>
                  <div className="border border-gray-200 rounded-lg p-3">
                    <div className="text-xs text-gray-500">Lines without a price</div>
                    <div className="text-lg font-semibold">{consumption.unpricedLines}</div>
                  </div>
                </div>
                <h3 className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">By department</h3>
                <table className="w-full text-sm mb-5">
                  <thead>
                    <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                      <th className="px-3 py-2 font-medium">Department</th>
                      <th className="px-3 py-2 font-medium text-right">Qty issued</th>
                      <th className="px-3 py-2 font-medium text-right">Value ({currency})</th>
                      <th className="px-3 py-2 font-medium text-right">Lines</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {consumption.departments.length === 0 && <tr><td colSpan={4}><Empty label="Nothing issued this month" /></td></tr>}
                    {consumption.departments.map((d) => (
                      <tr key={d.name}>
                        <td className="px-3 py-2">{d.name}</td>
                        <td className="px-3 py-2 text-right">{d.qty}</td>
                        <td className="px-3 py-2 text-right">{fmtMoney(d.value)}</td>
                        <td className="px-3 py-2 text-right text-gray-500">{d.lines}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <h3 className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">By item</h3>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                      <th className="px-3 py-2 font-medium">Item</th>
                      <th className="px-3 py-2 font-medium text-right">Qty issued</th>
                      <th className="px-3 py-2 font-medium text-right">Value ({currency})</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {consumption.items.map((i) => (
                      <tr key={i.code}>
                        <td className="px-3 py-2">{i.code} — {i.name}</td>
                        <td className="px-3 py-2 text-right">{i.qty} {i.unit}</td>
                        <td className="px-3 py-2 text-right">{fmtMoney(i.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </Card>
          )}

          {/* monthly spending lives in its own Purchases tab now */}
        </>
      )}

      {/* ============ modals ============ */}

      {/* requester withdraws a request that is still waiting for approval */}
      {withdrawFor && (
        <ConfirmDialog
          title={`Withdraw ${withdrawFor.docNumber}?`}
          description="The request is cancelled and disappears from the approver's inbox. You can raise a new one afterwards."
          confirmLabel="Withdraw"
          variant="danger"
          onClose={() => setWithdrawFor(null)}
          onConfirm={async () => { await doWithdraw(withdrawFor.id); }}
        />
      )}

      {/* edit an own request while it is still awaiting approval */}
      {editFor && (
        <Modal title={`Edit ${editFor.docNumber}`} onClose={() => { if (!editBusy) setEditFor(null); }} error={editError}>
          <div className="space-y-3">
            <p className="text-xs text-gray-500">
              The approver has not decided yet, so the items can still be corrected. Adding a missing item? Add a line here.
            </p>
            {editDraft.map((line, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <Select
                  className="flex-1"
                  value={line.itemId}
                  onChange={(e) => setEditDraft((d) => d.map((l, i) => (i === idx ? { ...l, itemId: e.target.value } : l)))}
                >
                  <option value="">— Item —</option>
                  {items.map((i) => <option key={i.id} value={i.id}>{i.code} — {i.name}</option>)}
                </Select>
                <NumberField
                  min={1}
                  integer
                  className="!w-24"
                  value={line.quantity}
                  onChange={(quantity) => setEditDraft((d) => d.map((l, i) => (i === idx ? { ...l, quantity } : l)))}
                />
                <button
                  type="button"
                  className="text-xs text-red-600 hover:underline"
                  onClick={() => setEditDraft((d) => d.filter((_, i) => i !== idx))}
                >
                  remove
                </button>
              </div>
            ))}
            <Button variant="ghost" onClick={() => setEditDraft((d) => [...d, { itemId: '', quantity: 1 }])}>+ Add item</Button>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" disabled={editBusy} onClick={() => setEditFor(null)}>Cancel</Button>
              <Button
                disabled={editBusy || editDraft.length === 0 || editDraft.some((l) => !l.itemId || l.quantity < 1)}
                onClick={() => void doSaveEdit()}
              >
                {editBusy ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* hand-over record — who collected the items */}
      {handOverFor && (
        <Modal
          title={`Hand over ${handOverFor.docNumber}`}
          onClose={() => { if (!handOverBusy) setHandOverFor(null); }}
          error={handOverError}
        >
          <div className="space-y-3 text-sm">
            <p className="text-xs text-gray-500">
              Stock is deducted now. Recording who collected the items closes the gap between "handed over" and "I never got them".
            </p>
            <div>
              <label className="block text-xs text-gray-500 mb-1" htmlFor="handover-received-by">Received by (optional)</label>
              <Input
                id="handover-received-by"
                placeholder="Name of the person collecting"
                value={handOverName}
                onChange={(e) => setHandOverName(e.target.value)}
              />
            </div>
            <div className="text-xs text-gray-500">
              {(handOverFor.supplyRequest?.lines ?? []).map((l) => (
                <div key={l.id}>
                  {l.item.code} — {l.item.name}
                  {l.status === 'FULFILLED' ? ' — already issued' : (
                    <>
                      {' '}×{l.quantity} · <span className={l.quantity > freeOf(l.item) ? 'text-amber-700 font-medium' : ''}>{freeOf(l.item)} free</span>
                      {l.item.reserved ? ` (${l.item.balance} on shelf, ${l.item.reserved} reserved)` : ''}
                    </>
                  )}
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" disabled={handOverBusy} onClick={() => setHandOverFor(null)}>Cancel</Button>
              <Button disabled={handOverBusy} onClick={() => void doHandOver()}>
                {handOverBusy ? 'Handing over…' : 'Hand over & deduct stock'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
      {/* hand-over refused: another approved request holds the stock */}
      {reserveWarn && (
        <ConfirmDialog
          title="Stock is reserved for another request"
          description={
            <>
              <p>{reserveWarn.info.message}</p>
              <ul className="mt-2 space-y-1 text-xs">
                {reserveWarn.info.lines.map((l) => (
                  <li key={l.code}>
                    <span className="font-medium">{l.code}</span> — need {l.requested}, {l.available} free ({l.reserved} reserved of {l.balance} on shelf)
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-gray-500">
                Handing over anyway takes stock the other approved request is waiting for — that request will come up short later.
              </p>
            </>
          }
          confirmLabel="Hand over anyway"
          variant="danger"
          onClose={() => setReserveWarn(null)}
          onConfirm={async () => {
            const w = reserveWarn;
            await doFulfill(w.requestId, w.receivedByName, true);
            setReserveWarn(null);
          }}
        />
      )}
      {/* buying stage — the day the requester should come back (today / tomorrow quick picks) */}
      {buyFor && (
        <Modal title={`Buying ${buyFor.docNumber}`} onClose={() => { if (!buyBusy) setBuyFor(null); }} error={buyError}>
          <div className="space-y-3 text-sm">
            <p className="text-xs text-gray-500">
              The requester sees this day (and your note) while the items are being bought. No stock is deducted yet.
            </p>
            <div>
              <label className="block text-xs text-gray-500 mb-1" htmlFor="buy-ready-on">Ready to collect on</label>
              <div className="flex flex-wrap items-center gap-2">
                {[{ label: 'Today', offset: 0 }, { label: 'Tomorrow', offset: 1 }].map((q) => (
                  <button
                    key={q.label}
                    type="button"
                    className={`px-2.5 py-1 rounded-full border text-xs transition-colors ${
                      buyForm.date === dayInput(q.offset)
                        ? 'border-yellow-600 bg-yellow-50 text-yellow-800'
                        : 'border-gray-200 text-gray-600 hover:border-yellow-400'
                    }`}
                    onClick={() => setBuyForm({ ...buyForm, date: dayInput(q.offset) })}
                  >
                    {q.label}
                  </button>
                ))}
                <Input
                  id="buy-ready-on"
                  type="date"
                  className="!w-44"
                  value={buyForm.date}
                  onChange={(e) => setBuyForm({ ...buyForm, date: e.target.value })}
                />
              </div>
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1" htmlFor="buy-note">Note for the requester (optional)</label>
              <Input
                id="buy-note"
                placeholder="e.g. ordered from City Mart · PO-0042"
                value={buyForm.note}
                onChange={(e) => setBuyForm({ ...buyForm, note: e.target.value })}
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" disabled={buyBusy} onClick={() => setBuyFor(null)}>Cancel</Button>
              <Button disabled={buyBusy || !buyForm.date} onClick={() => void doBuy()}>
                {buyBusy ? 'Saving…' : 'Mark as buying'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* admin-cancel with reason (replaces window.prompt) */}
      {cancelFor && (
        <ConfirmDialog
          title={`Cancel ${cancelFor.docNumber}?`}
          description="The request is withdrawn and the requester is notified with your reason."
          confirmLabel="Cancel request"
          variant="danger"
          withNote
          notePlaceholder="Cancellation reason (notifies the requester)"
          onClose={() => setCancelFor(null)}
          onConfirm={async (note) => { await doAdminCancel(cancelFor.id, note || undefined); }}
        />
      )}

      {/* cannot-fulfill with reason (replaces window.prompt) */}
      {rejectFor && (
        <ConfirmDialog
          title={`Cannot fulfill ${rejectFor.docNumber}?`}
          description="The request is rejected and the requester is notified with your reason."
          confirmLabel="Reject request"
          variant="danger"
          withNote
          notePlaceholder="Reason (notifies the requester)"
          onClose={() => setRejectFor(null)}
          onConfirm={async (note) => { await doRejectFulfill(rejectFor.id, note || undefined); }}
        />
      )}
      {/* single-item quick request */}
      {requestFor && (
        <ConfirmDialog
          title={`Request ${requestFor.name}?`}
          description={<>
            Request <b>{requestQty} {requestFor.unit}</b> of {requestFor.code} — {requestFor.name}. Available now:{' '}
            <b>{freeOf(requestFor)}</b>
            {requestFor.reserved ? ` (${requestFor.reserved} reserved for approved requests)` : ''}.{' '}
            {requestQty > freeOf(requestFor) && (
              <span className="text-amber-700">That is more than is available — Administration will buy the shortfall. </span>
            )}
            The Administration Department approves and issues the items.
          </>}
          confirmLabel="Submit request"
          onClose={() => setRequestFor(null)}
          onConfirm={async () => { await submitSingle(); }}
        >
          <div className="mt-3">
            <label htmlFor="inventory-quantity-requestfor-unit" className="block text-xs text-gray-500 mb-1">Quantity ({requestFor.unit})</label>
            <NumberField id="inventory-quantity-requestfor-unit" min={1} integer value={requestQty} onChange={setRequestQty} />
            <label htmlFor="inventory-note-optional" className="block text-xs text-gray-500 mb-1 mt-2">Note (optional)</label>
            <Input id="inventory-note-optional" value={requestNote} onChange={(e) => setRequestNote(e.target.value)} />
          </div>
        </ConfirmDialog>
      )}

      {/* item create/edit */}
      {itemForm && (
        <ConfirmDialog
          title={editingItem ? `Edit ${editingItem.code}` : 'New inventory item'}
          description={editingItem ? 'Balance changes only through restock / issue transactions.' : 'Opening balance is recorded as a PURCHASE transaction in the ledger.'}
          confirmLabel={editingItem ? 'Save' : 'Create item'}
          onClose={() => { setItemForm(null); setEditingItem(null); }}
          onConfirm={async () => { await saveItem(); }}
        >
          <div className="mt-3 space-y-3">
            <Input placeholder="Item name *" value={itemForm.name ?? ''} onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })} />
            <div className="grid grid-cols-2 gap-3">
              <Select value={itemForm.category ?? 'STATIONERY'} onChange={(e) => setItemForm({ ...itemForm, category: e.target.value })}>
                {ITEM_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </Select>
              <Input placeholder="Unit (pcs, box, ream…)" value={itemForm.unit ?? ''} onChange={(e) => setItemForm({ ...itemForm, unit: e.target.value })} />
              {!editingItem && (
                <NumberField min={0} integer placeholder="Opening balance" value={itemForm.balance ?? 0} onChange={(balance) => setItemForm({ ...itemForm, balance })} />
              )}
              <NumberField min={0} integer placeholder="Min stock (alert threshold)" value={itemForm.minStock ?? 0} onChange={(minStock) => setItemForm({ ...itemForm, minStock })} />
              <Input
                type="number"
                min={0}
                placeholder="Reorder level (auto top-up target)"
                title="When balance drops to/below this, a reorder suggestion is raised. Empty = ≈3× the alert threshold."
                value={itemForm.reorderLevel ?? ''}
                onChange={(e) => setItemForm({ ...itemForm, reorderLevel: e.target.value === '' ? null : Number(e.target.value) })}
              />
            </div>
            <Textarea rows={2} placeholder="Description (optional)" value={itemForm.description ?? ''} onChange={(e) => setItemForm({ ...itemForm, description: e.target.value })} />
          </div>
        </ConfirmDialog>
      )}

      {/* cart review — proper modal (screenshot request) */}
      {showCart && cartLines.length > 0 && (
        <Modal
          title={`Your supply request — ${cartLines.length} item${cartLines.length === 1 ? '' : 's'}`}
          error={error}
          onClose={() => setShowCart(false)}
        >
          {shortLines.length > 0 && (
            <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <b>Not enough free stock:</b>{' '}
              {shortLines.map((l) => `${l.item!.name} — asked ${l.q}, available ${freeOf(l.item)}${l.item!.reserved ? ` (${l.item!.reserved} reserved for approved requests)` : ''}`).join(' · ')}
              {' — '}Administration will buy the shortfall.
            </div>
          )}
          <table className="w-full text-sm mb-3">
            <tbody className="divide-y divide-gray-100">
              {cartLines.map(([id, q]) => {
                const item = items.find((i) => i.id === id);
                return (
                  <tr key={id}>
                    <td className="py-2">
                      <div className="font-medium text-gray-700">{item?.name}</div>
                      <div className="text-[11px] text-gray-400">
                        {item?.code} · {freeOf(item)} available
                        {item?.reserved ? ` · ${item.reserved} reserved` : ''} {item?.unit}
                      </div>
                    </td>
                    <td className="py-2 text-right">
                      <NumberField min={1} integer className="!w-24" value={q}
                        onChange={(n) => setCart({ ...cart, [id]: n })} />
                    </td>
                    <td className="py-2 text-right text-gray-400">{item?.unit}</td>
                    <td className="py-2 text-right">
                      <button className="text-red-600 hover:underline" onClick={() => setCart(({ [id]: _, ...rest }) => rest)}>Remove</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <Textarea rows={2} placeholder="Note (optional)" value={cartNote} onChange={(e) => setCartNote(e.target.value)} />
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setShowCart(false)}>Keep browsing</Button>
            <Button onClick={submitCart} disabled={busy}>{busy ? 'Submitting…' : 'Submit Request'}</Button>
          </div>
        </Modal>
      )}

      {/* item photo preview (lightbox) */}
      {previewFor && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/85 p-3 backdrop-blur-sm sm:p-6" onClick={() => setPreviewFor(null)}>
          <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-slate-900 shadow-2xl ring-1 ring-white/10" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold text-white">{previewFor.name}</h3>
                <p className="text-[11px] text-white/50">{previewFor.code} · {previewFor.balance} {previewFor.unit} in stock</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {canManage && (
                  <button
                    type="button"
                    onClick={() => {
                      const it = previewFor;
                      setPreviewFor(null);
                      openImageModal(it);
                    }}
                    className="rounded-lg border border-white/20 px-2.5 py-1.5 text-xs font-medium text-white/90 hover:bg-white/10"
                  >
                    Change photo
                  </button>
                )}
                <button
                  type="button"
                  className="grid h-8 w-8 place-items-center rounded-full text-lg leading-none text-white/80 hover:bg-white/10 hover:text-white"
                  onClick={() => setPreviewFor(null)}
                  aria-label="Close preview"
                >
                  ×
                </button>
              </div>
            </div>
            <ZoomableImage
              ticketPath={itemImagePath(previewFor)}
              alt={previewFor.name}
              resetKey={previewFor.id}
              className="h-[70vh] w-full"
              fallback={<div className="py-20 text-sm text-white/60">No photo</div>}
            />
          </div>
        </div>
      )}

      {/* item photo upload */}
      {imageFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setImageFor(null)}>
          <div className="bg-white rounded-xl shadow-xl max-w-sm w-full p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-semibold text-gray-800 mb-1">Item photo — {imageFor.code}</h3>
            <p className="text-xs text-gray-500 mb-3">{imageFor.name} · shown to everyone in the catalog (auto-resized to 512 px)</p>
            <div className="mb-3 flex items-center justify-center h-40 rounded-lg border border-dashed border-gray-300 bg-gray-50 overflow-hidden">
              {imagePreview ? (
                <img src={imagePreview} alt="" className="h-full object-contain" />
              ) : !imageRemove && imageFor.imageStoredName ? (
                <TicketImg path={itemImagePath(imageFor)} alt="" className="h-full object-contain" />
              ) : (
                <span className="text-xs text-gray-400">No image selected</span>
              )}
            </div>
            <input type="file" accept="image/*" className="text-sm mb-3" onChange={(e) => pickImage(e.target.files?.[0] ?? null)} />
            {imgError && <div className="text-sm text-red-600 mb-2">{imgError}</div>}
            <div className="flex gap-2 justify-end">
              {imageFor.imageStoredName && !imageRemove && !imageFile && (
                <Button variant="ghost" onClick={removePickedImage}>Remove photo</Button>
              )}
              <Button variant="ghost" onClick={closeImageModal}>Cancel</Button>
              <Button
                onClick={saveImage}
                disabled={imgBusy || (!imageFile && !imageRemove)}
              >
                {imgBusy ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* item delete confirm */}
      {deletingItem && (
        <ConfirmDialog
          title={`Delete ${deletingItem.code} — ${deletingItem.name}?`}
          description="Items with transaction history cannot be deleted (deactivate instead). This cannot be undone."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={async () => {
            setError('');
            try {
              await api(`/inventory/items/${deletingItem.id}`, { method: 'DELETE' });
              setDeletingItem(null);
              load();
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Failed');
              setDeletingItem(null);
            }
          }}
          onClose={() => setDeletingItem(null)}
        />
      )}

      {/* issue-to-asset modal (§14/§24) — stock handed to a fixed asset */}
      {issueFor && (
        <Modal title={`Issue to asset — ${issueFor.code} ${issueFor.name}`} onClose={() => { setIssueFor(null); setIssueDupBody(null); setIssueDupMessage(''); }} error={issueError || null}>
          {issueDupBody && (
            <ConfirmDialog
              title="This stock issue is already on file"
              description={issueDupMessage}
              confirmLabel="Issue it again"
              onConfirm={resubmitIssueDuplicate}
              onClose={() => { setIssueDupBody(null); setIssueDupMessage(''); }}
            />
          )}
          <div className="grid gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Asset</label>
              <Select value={issueForm.assetId} onChange={(e) => setIssueForm({ ...issueForm, assetId: e.target.value })}>
                <option value="">— choose asset —</option>
                {issueAssets.map((a) => <option key={a.id} value={a.id}>{a.assetCode} · {a.name}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Quantity (balance {issueFor.balance} {issueFor.unit})</label>
              <Input type="number" min={1} value={issueForm.quantity} onChange={(e) => setIssueForm({ ...issueForm, quantity: Number(e.target.value) })} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">Note</label>
              <Input value={issueForm.note} onChange={(e) => setIssueForm({ ...issueForm, note: e.target.value })} placeholder="e.g. Toner swap" />
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => setIssueFor(null)}>Cancel</Button>
            <Button disabled={issueBusy || !issueForm.assetId || !(issueForm.quantity > 0)} onClick={submitIssue}>{issueBusy ? 'Issuing…' : 'Issue stock'}</Button>
          </div>
        </Modal>
      )}

      {/* ledger drawer — Who / When / What for every stock movement */}
      {historyFor && (
        <Modal title={`Ledger — ${historyFor.code} ${historyFor.name}`} onClose={() => setHistoryFor(null)}>
          <div className="text-sm text-gray-600 mb-3">
            Balance now: <b>{historyFor.balance} {historyFor.unit}</b> · alert threshold {historyFor.minStock}
            {lifetime ? ` · Lifetime purchased: ${lifetime.qty} ${lifetime.unit} (${fmtMoney(lifetime.cost)})` : ''}
          </div>
          {/* filters — type + date window */}
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden">
              {([['ALL', 'All'], ['IN', 'Received'], ['OUT', 'Issued']] as const).map(([k, label]) => (
                <button
                  key={k}
                  className={`px-3 py-1 text-xs font-medium transition-colors ${ledgerFilter === k ? 'bg-yellow-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                  onClick={() => setLedgerFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="text-gray-300">|</span>
            <label className="text-xs text-gray-500">From</label>
            <input
              type="date"
              className="text-xs border border-gray-200 rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-yellow-500/40"
              value={ledgerFrom}
              onChange={(e) => setLedgerFrom(e.target.value)}
            />
            <label className="text-xs text-gray-500">To</label>
            <input
              type="date"
              className="text-xs border border-gray-200 rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-yellow-500/40"
              value={ledgerTo}
              onChange={(e) => setLedgerTo(e.target.value)}
            />
            {filterActive && (
              <button
                className="text-xs text-gray-400 hover:text-gray-600 underline"
                onClick={() => { setLedgerFilter('ALL'); setLedgerFrom(''); setLedgerTo(''); }}
              >
                Clear
              </button>
            )}
            <span className="ml-auto text-xs text-gray-400">{filteredHistory.length} of {history.length} entries</span>
          </div>
          <div className="max-h-96 overflow-y-auto border border-gray-100 rounded-lg">
            {history.length === 0 ? (
              <div className="text-sm text-gray-400 p-4">No transactions yet.</div>
            ) : filteredHistory.length === 0 ? (
              <div className="text-sm text-gray-400 p-4">No entries match the current filter.</div>
            ) : (
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-gray-400 uppercase bg-gray-50 sticky top-0">
                    <th className="py-2 px-2 font-medium">When</th>
                    <th className="py-2 px-2 font-medium">Type</th>
                    <th className="py-2 px-2 font-medium">Who</th>
                    <th className="py-2 px-2 font-medium">What</th>
                    <th className="py-2 px-2 text-right font-medium">Qty</th>
                    <th className="py-2 px-2 text-right font-medium">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {filteredHistory.map((t) => (
                    <tr key={t.id}>
                      <td className="py-2 px-2 whitespace-nowrap text-gray-500" title={fmtDateTime(t.createdAt)}>
                        {fmtDate(t.createdAt)}<br />
                        <span className="text-[10px] text-gray-400">{fmtTime(t.createdAt)}</span>
                      </td>
                      <td className="py-2 px-2">
                        <Badge color={t.quantity >= 0 ? 'green' : 'blue'}>{t.type}</Badge>
                      </td>
                      <td className="py-2 px-2">
                        {t.type === 'ISSUE' ? (
                          <>
                            <div className="font-medium text-gray-700" title="Received the items"><NavGlyph name="user" className="w-3.5 h-3.5 inline align-[-2px]" /> {t.issuedTo ?? '—'}</div>
                            <div className="text-[10px] text-gray-400" title="Recorded by">by {t.createdBy?.fullName ?? '—'}</div>
                          </>
                        ) : (
                          <div className="text-gray-500">{t.createdBy?.fullName ?? '—'}</div>
                        )}
                      </td>
                      <td className="py-2 px-2 text-gray-500 max-w-[220px]">
                        {t.reference && <div className="font-mono text-[11px] text-gray-600">{t.reference}</div>}
                        {t.requestTitle && <div className="truncate" title={t.requestTitle}>{t.requestTitle}</div>}
                        {t.unitPrice != null && <div className="text-[10px] text-gray-400">@ {fmtMoney(Number(t.unitPrice))}</div>}
                        {!t.reference && !t.requestTitle && t.unitPrice == null && '—'}
                      </td>
                      <td className={`py-2 px-2 text-right font-medium whitespace-nowrap ${t.quantity >= 0 ? 'text-green-700' : 'text-blue-700'}`}>
                        {t.quantity > 0 ? '+' : ''}{t.quantity}
                      </td>
                      <td className="py-2 px-2 text-right text-gray-500 whitespace-nowrap">{t.balanceAfter}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
