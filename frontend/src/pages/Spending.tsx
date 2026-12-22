/**
 * Administration Spend — one entry for money that leaves the office.
 *
 * The office used to type the same kyat in three places (petty cash, the asset's
 * history, the service log) and the third one was usually forgotten. This form
 * writes all of it in one submission, and refuses the combinations that would
 * count the same money twice.
 *
 * Layout: three numbered steps — 1 · The money, 2 · What it was for (an asset
 * or a vehicle fuel fill), 3 · Extra records (service log, store purchase,
 * store usage). A one-line summary above the button always says exactly what
 * the submit will write, and the button stays disabled until the entry is
 * complete, with the missing piece named next to it.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, hasPermission, isDuplicateError, duplicateDialogText } from '../api';
import { PageHeader, Card, Button, Input, NumberField, Select, Table, Empty } from '../components/ui';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { VehicleExpenseDeleteDialog } from '../components/VehicleExpenseDeleteDialog';
import { usePrCurrency } from '../util/pricing';

interface AssetOption { id: string; assetCode: string; name: string }
interface VehicleOption { id: string; vehicleNo: string; brandModel: string; status?: string; currentMileage?: number }
interface ItemOption { id: string; code: string; name: string; unit: string; balance: number }
interface SupplierOption { id: string; name: string }

/** An open bill an expense may settle — fetched from GET /petty-cash/open-bills. */
interface BillOption {
  id: string;
  invoiceNumber: string;
  balance: number;
  supplier: { id: string; name: string };
}

/** One EXPENSE row of the petty-cash ledger — the Entry List on this page. */
interface EntryRow {
  id: string;
  code: string;
  date: string;
  amount: string;
  payee?: string | null;
  description?: string | null;
  account?: { code?: string | null; name: string } | null;
  createdBy?: { username: string; fullName?: string } | null;
  invoice?: { id: string; invoiceNumber: string } | null;
  payment?: { id: string; paymentNumber: string; invoiceId: string } | null;
}

type PresetId = 'general' | 'fuel' | 'repair' | 'service' | 'purchase' | 'issue';

const PRESETS: { id: PresetId; label: string; hint: string }[] = [
  { id: 'general', label: 'General spend', hint: 'Money out, with an optional asset charge.' },
  { id: 'fuel', label: 'Vehicle fuel fill', hint: "Writes the money and the car's fuel record together." },
  { id: 'repair', label: 'Vehicle repair', hint: "Writes the money and the car's repair record together." },
  { id: 'service', label: 'Machine service', hint: 'Money out plus a service log on the asset — counted once.' },
  { id: 'purchase', label: 'Stock purchase', hint: 'Direct buy into the store (no PO / goods receipt). The stock rises.' },
  { id: 'issue', label: 'Stock issue', hint: 'Stock already paid for goes onto an asset — no money now.' },
];

interface SpendResult {
  pettyCash: { id: string; code: string; amount: string } | null;
  assetCost: { id: string; kind: string; amount: string } | null;
  maintenance: { id: string; code: string } | null;
  stock: { itemCode: string; quantity: number; balanceAfter: number }[];
  purchases: { itemCode: string; quantity: number; balanceAfter: number }[];
  vehicleExpense: { id: string; vehicleId: string; amount: string; litres: string | null; type?: string } | null;
  total: number;
}

const COST_KINDS = ['SERVICE', 'REPAIR', 'PART', 'CONSUMABLE', 'PURCHASE', 'OTHER'];
const SERVICE_TYPES = ['CORRECTIVE', 'PREVENTIVE', 'INSPECTION', 'WARRANTY_SERVICE', 'EMERGENCY'];

const today = () => new Date().toISOString().slice(0, 10);
/** Petty-cash code written into a car-expense description (e.g. "PC-0012"), if any. */
const pcCodeOf = (description?: string | null) => {
  const m = /(?:^|\s)(PC-[0-9A-Za-z]+)/.exec(description ?? '');
  return m ? m[1] : null;
};
const emptyForm = () => ({
  date: today(),
  description: '',
  amount: '',
  payee: '',
  paidFrom: 'PETTY_CASH',
  assetId: '',
  vehicleId: '',
  litres: '',
  odometerKm: '',
  costKind: 'SERVICE',
  accountId: '',
  serviceType: 'CORRECTIVE',
  problem: '',
  workDone: '',
  nextDueDate: '',
});

/** One numbered step of the form: step badge + title + one plain sentence. */
function Step({ n, title, hint, children }: { n: number; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="mt-6 first:mt-0 border-t border-gray-100 pt-5 first:border-t-0 first:pt-0">
      <div className="flex items-baseline gap-2.5 mb-3">
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gold/20 text-xs font-bold text-gray-800">{n}</span>
        <h2 className="text-sm font-semibold text-gray-800">{title}</h2>
        {hint && <span className="text-xs text-gray-600">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function FieldLabel({ children, required, htmlFor }: { children: React.ReactNode; required?: boolean; htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="block text-xs font-medium text-gray-500 mb-1">
      {children}
      {required && <span className="text-red-500"> *</span>}
    </label>
  );
}

export default function Spending() {
  const currency = usePrCurrency();
  const canSpend = hasPermission('pettycash.manage');
  const canAssetsManage = hasPermission('assets.manage');
  const canFleetManage = hasPermission('fleet.manage');
  const canWrite = canSpend || canAssetsManage || canFleetManage;
  // mirrors the delete routes: fleet.manage OR pettycash.manage only
  const canDeleteVehicleExpense = canSpend || canFleetManage;
  // Loader gates (Plan section 4d): pickers only need READ rights — the write
  // right is enforced by the POST route itself.
  const canReadAssets = hasPermission('assets.read');
  const canStockRead = hasPermission('inventory.read') || hasPermission('procurement.manage');
  const canFleet = hasPermission('fleet.read');
  const canReadEntries = hasPermission('pettycash.read');
  // mirrors GET /petty-cash/open-bills (same set as the Petty Cash page)
  const canSeeBills =
    hasPermission('procurement.read') || hasPermission('procurement.manage') ||
    hasPermission('pettycash.read') || hasPermission('payments.read');
  const canPickSupplier = hasPermission('suppliers.read') || hasPermission('procurement.manage');

  const [form, setForm] = useState(emptyForm());
  const [stockLines, setStockLines] = useState<{ itemId: string; quantity: number }[]>([]);
  const [purchaseLines, setPurchaseLines] = useState<{ itemId: string; quantity: number; unitPrice: number }[]>([]);
  const [assets, setAssets] = useState<AssetOption[]>([]);
  const [vehicles, setVehicles] = useState<VehicleOption[]>([]);
  const [items, setItems] = useState<ItemOption[]>([]);
  const [pick, setPick] = useState({ itemId: '', quantity: 1 });
  const [buy, setBuy] = useState({ itemId: '', quantity: 1, unitPrice: '' });
  const [accounts, setAccounts] = useState<{ id: string; code?: string | null; name: string }[]>([]);
  const [busy, setBusy] = useState(false);
  /** The exact body the server refused as a duplicate (409). Confirming
   *  resubmits it with allowDuplicate; anything else in the form discards it. */
  const [dupBody, setDupBody] = useState<Record<string, unknown> | null>(null);
  const [dupMessage, setDupMessage] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<SpendResult | null>(null);
  const [linkError, setLinkError] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [amountTouched, setAmountTouched] = useState(false);
  const [preset, setPreset] = useState<PresetId>('general');
  const [supplierId, setSupplierId] = useState('');
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [supplierActive, setSupplierActive] = useState(0);
  const [suppliers, setSuppliers] = useState<SupplierOption[]>([]);
  const [invoiceId, setInvoiceId] = useState('');
  const [bills, setBills] = useState<BillOption[]>([]);
  const [entries, setEntries] = useState<EntryRow[]>([]);
  const [entriesLoading, setEntriesLoading] = useState(true);
  const [entriesError, setEntriesError] = useState('');
  const [searchParams] = useSearchParams();
  const [listTab, setListTab] = useState<'pettycash' | 'fuel' | 'repair' | 'service' | 'stock'>((searchParams.get('tab') as any) || 'pettycash');
  useEffect(() => {
    const t = searchParams.get('tab');
    if (t && ['pettycash', 'fuel', 'repair', 'service', 'stock'].includes(t)) setListTab(t as any);
  }, [searchParams]);
  const [fuelFills, setFuelFills] = useState<any[]>([]);
  const [fuelLoading, setFuelLoading] = useState(false);
  const [fuelError, setFuelError] = useState('');
  const [repairRows, setRepairRows] = useState<any[]>([]);
  const [repairLoading, setRepairLoading] = useState(false);
  const [repairError, setRepairError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string; kind: 'fuel' | 'repair'; vehicleLabel: string;
    date: string; amount: number; description: string | null; pcCode: string | null;
    /** P2-2: the linked petty-cash row, when the expense carries one */
    pettyCash: { id: string; code: string; amount: number; date: string } | null;
  } | null>(null);
  const [maintRecords, setMaintRecords] = useState<any[]>([]);
  const [maintLoading, setMaintLoading] = useState(false);
  const [maintError, setMaintError] = useState('');
  const [stockSpending, setStockSpending] = useState<any>(null);
  const [stockLoading, setStockLoading] = useState(false);
  const [stockError, setStockError] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [lastFill, setLastFill] = useState<{ odometerKm: number; expenseDate: string } | null>(null);
  const [lastFillLoading, setLastFillLoading] = useState(false);
  // P2-4: vehicle picker filter — active (not out-of-service) vehicles by default
  const [vehicleQuery, setVehicleQuery] = useState('');
  const [vehicleOpen, setVehicleOpen] = useState(false);
  const [vehicleActive, setVehicleActive] = useState(0);
  const [showOutOfService, setShowOutOfService] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);

  useEffect(() => {
    void (async () => {
      if (canReadAssets) {
        try { setAssets(await api<AssetOption[]>('/assets')); } catch { /* no assets.read → no asset picker */ }
      }
      if (canFleet) {
        try { setVehicles(await api<VehicleOption[]>('/fleet/vehicles')); } catch { /* no fleet.read → no fuel form */ }
      }
      if (canStockRead) {
        try { setItems(await api<ItemOption[]>('/inventory/items')); } catch { /* same */ }
      }
      // Accounts: no gate — the Petty Cash page loads them the same way and
      // the picker is optional (the row still records without an account).
      try { setAccounts(await api<{ id: string; code?: string | null; name: string }[]>('/procurement/accounts')); } catch { /* optional */ }
      if (canPickSupplier) {
        try { setSuppliers(await api<SupplierOption[]>('/suppliers')); } catch { /* free-text payee stays */ }
      }
    })();
  }, [canReadAssets, canStockRead, canFleet, canPickSupplier]);

  const loadEntries = useCallback(async () => {
    if (!canReadEntries) return;
    setEntriesLoading(true);
    setEntriesError('');
    try {
      const params = new URLSearchParams({ type: 'EXPENSE' });
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const data = await api<{ items: EntryRow[] }>(`/petty-cash?${params.toString()}`);
      setEntries(data.items ?? []);
    } catch (e) {
      setEntriesError(e instanceof Error ? e.message : 'Failed to load entries');
    } finally {
      setEntriesLoading(false);
    }
  }, [canReadEntries, from, to]);

  useEffect(() => { void loadEntries(); }, [loadEntries]);

  const listQuery = useCallback((take?: number) => {
    const params = new URLSearchParams();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (take) params.set('take', String(take));
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }, [from, to]);

  const loadFuelFills = useCallback(async () => {
    setFuelLoading(true); setFuelError('');
    try {
      const data = await api<any[]>(`/fleet/fuel-fills${listQuery(200)}`);
      setFuelFills(data ?? []);
    } catch (e) {
      setFuelError(e instanceof Error ? e.message : 'Failed to load fuel fills');
    } finally { setFuelLoading(false); }
  }, [listQuery]);

  const loadRepairs = useCallback(async () => {
    setRepairLoading(true); setRepairError('');
    try {
      const data = await api<any[]>(`/fleet/vehicle-repairs${listQuery(200)}`);
      setRepairRows(data ?? []);
    } catch (e) {
      setRepairError(e instanceof Error ? e.message : 'Failed to load vehicle repairs');
    } finally { setRepairLoading(false); }
  }, [listQuery]);

  const loadMaint = useCallback(async () => {
    setMaintLoading(true); setMaintError('');
    try {
      const data = await api<any[]>(`/maintenance/records${listQuery()}`);
      setMaintRecords(data ?? []);
    } catch (e) {
      setMaintError(e instanceof Error ? e.message : 'Failed to load service records');
    } finally {
      setMaintLoading(false);
    }
  }, [listQuery]);

  const loadStock = useCallback(async () => {
    setStockLoading(true); setStockError('');
    try {
      const params = new URLSearchParams();
      if (from) params.set('start', from);
      if (to) params.set('end', to);
      const data = await api<any>(`/inventory/spending?${params.toString()}`);
      setStockSpending(data);
    } catch (e) {
      setStockError(e instanceof Error ? e.message : 'Failed to load stock spending');
    } finally { setStockLoading(false); }
  }, [from, to]);

  useEffect(() => {
    if (listTab === 'fuel') void loadFuelFills();
    else if (listTab === 'repair') void loadRepairs();
    else if (listTab === 'service') void loadMaint();
    else if (listTab === 'stock') void loadStock();
  }, [listTab, loadFuelFills, loadRepairs, loadMaint, loadStock]);

  const loadBills = useCallback(async () => {
    if (!canSeeBills) return;
    try {
      const r = await api<{ items: BillOption[] }>('/petty-cash/open-bills');
      setBills(r.items ?? []);
    } catch {
      setBills([]);
    }
  }, [canSeeBills]);

  const usingStock = stockLines.length > 0;
  const usingPurchase = purchaseLines.length > 0;
  const amount = Number(form.amount || 0);
  const litres = Number(form.litres || 0);
  const vehicle = vehicles.find((v) => v.id === form.vehicleId) ?? null;
  const vehicleLabel = (v: VehicleOption) => `${v.vehicleNo} · ${v.brandModel}${v.status === 'OUT_OF_SERVICE' ? ' (out of service)' : ''}`;
  const supplierNeedle = form.payee.trim().toLowerCase();
  const supplierMatches = suppliers.filter((s) => !supplierNeedle || s.name.toLowerCase().includes(supplierNeedle)).slice(0, 8);
  const supplierActiveIndex = supplierOpen && supplierMatches.length > 0
    ? Math.min(Math.max(supplierActive, 0), supplierMatches.length - 1)
    : -1;
  const pickSupplier = (s: SupplierOption) => {
    setSupplierId(s.id);
    setForm((f) => ({ ...f, payee: s.name }));
    setSupplierOpen(false);
    setSupplierActive(0);
  };
  // P2-4: active vehicles first, with a text filter; the chosen one stays visible
  const outOfServiceCount = vehicles.filter((v) => v.status === 'OUT_OF_SERVICE').length;
  const vehicleNeedle = vehicleQuery.trim().toLowerCase();
  const vehicleMatches = vehicles.filter((v) => {
    if (!showOutOfService && v.status === 'OUT_OF_SERVICE' && v.id !== form.vehicleId) return false;
    if (!vehicleNeedle || v.id === form.vehicleId) return true;
    return `${v.vehicleNo} ${v.brandModel}`.toLowerCase().includes(vehicleNeedle);
  });
  const vehicleActiveIndex = vehicleOpen && vehicleMatches.length > 0
    ? Math.min(Math.max(vehicleActive, 0), vehicleMatches.length - 1)
    : -1;
  const pickVehicle = (v: VehicleOption) => {
    setForm((f) => ({ ...f, vehicleId: v.id }));
    setVehicleQuery(vehicleLabel(v));
    setVehicleOpen(false);
    setVehicleActive(0);
  };
  const asset = assets.find((a) => a.id === form.assetId) ?? null;
  const purchaseTotal = purchaseLines.reduce((s, l) => s + Number(l.unitPrice) * l.quantity, 0);
  const pickedBill = invoiceId ? bills.find((b) => b.id === invoiceId) : undefined;
  const invoiceOver = Boolean(pickedBill) && !usingStock && !usingPurchase && amount > (pickedBill?.balance ?? 0);
  const logFuel = preset === 'fuel';
  const logRepair = preset === 'repair';
  const logVehicleExpense = logFuel || logRepair;
  const logService = preset === 'service';
  // Step 3 has real fields only for service, stock purchase, or stock issue.
  const showExtraStep = logService || (canStockRead && (preset === 'purchase' || preset === 'issue'));
  // vehicle presets are only usable when the fleet list is available
  const canLogVehicle = canFleet && vehicles.length > 0;

  // P1-6: for a chosen vehicle, read its last fuel fill so the odometer field
  // can show the last reading and warn before submit (the server still guards)
  useEffect(() => {
    setLastFill(null);
    if (!modalOpen || !form.vehicleId || !logVehicleExpense || !canFleet) {
      setLastFillLoading(false);
      return;
    }
    let cancelled = false;
    setLastFillLoading(true);
    void (async () => {
      try {
        const data = await api<{ fills: any[] }>(`/fleet/vehicles/${form.vehicleId}/fuel-fills`);
        if (cancelled) return;
        const withOdo = (data.fills ?? []).filter((f: any) => f.odometerKm != null);
        const last = withOdo[withOdo.length - 1] ?? null;
        setLastFill(last ? { odometerKm: Number(last.odometerKm), expenseDate: last.expenseDate } : null);
      } catch {
        if (!cancelled) setLastFill(null);
      } finally {
        if (!cancelled) setLastFillLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [modalOpen, form.vehicleId, logVehicleExpense, canFleet]);

  const lastFillDay = lastFill ? new Date(lastFill.expenseDate).toISOString().slice(0, 10) : null;
  const typedOdometer = form.odometerKm === '' ? null : Number(form.odometerKm);
  const odometerBelowLast =
    !!lastFill && lastFillDay != null && typedOdometer != null && Number.isFinite(typedOdometer) &&
    form.date >= lastFillDay && typedOdometer < lastFill.odometerKm;
  const odometerBlocked = logFuel && odometerBelowLast;

  const addLine = () => {
    if (!pick.itemId || pick.quantity <= 0) return;
    setStockLines((prev) => {
      const found = prev.find((l) => l.itemId === pick.itemId);
      return found
        ? prev.map((l) => (l.itemId === pick.itemId ? { ...l, quantity: l.quantity + pick.quantity } : l))
        : [...prev, { itemId: pick.itemId, quantity: pick.quantity }];
    });
    setPick({ itemId: '', quantity: 1 });
  };

  /** Bought into the store: the entry pays for it and the stock rises. */
  const addPurchase = () => {
    if (!buy.itemId || buy.quantity <= 0) return;
    setPurchaseLines((prev) => {
      const found = prev.find((l) => l.itemId === buy.itemId);
      return found
        ? prev.map((l) => (l.itemId === buy.itemId ? { ...l, quantity: l.quantity + buy.quantity } : l))
        : [...prev, { itemId: buy.itemId, quantity: buy.quantity, unitPrice: Number(buy.unitPrice || 0) }];
    });
    setBuy({ itemId: '', quantity: 1, unitPrice: '' });
  };

  /** One preset drives the whole form (plan section 5.4): the payload is
   *  unchanged, switching preset clears the conflicting extras. */
  const applyPreset = (p: PresetId) => {
    setPreset(p);
    setError('');
    if (p !== 'issue') setStockLines([]);
    if (p !== 'purchase') setPurchaseLines([]);
    // switching preset clears the conflicting extras (asset, and the vehicle fields)
    setForm((f) => ({
      ...f,
      assetId: p === 'fuel' || p === 'repair' ? '' : f.assetId,
      vehicleId: '',
      litres: '',
      odometerKm: '',
    }));
    setVehicleQuery('');
    setVehicleOpen(false);
    setVehicleActive(0);
    setShowOutOfService(false);
  };

  const resetForm = () => {
    setForm(emptyForm());
    setPreset('general');
    setStockLines([]);
    setPurchaseLines([]);
    setSupplierId('');
    setSupplierOpen(false);
    setSupplierActive(0);
    setInvoiceId('');
    setVehicleQuery('');
    setVehicleOpen(false);
    setVehicleActive(0);
    setShowOutOfService(false);
    setClearConfirm(false);
    setAmountTouched(false);
    setError('');
  };

  const openModal = () => {
    resetForm();
    setResult(null);
    setLinkError('');
    setModalOpen(true);
    void loadBills();
  };

  const closeModal = () => {
    if (busy) return;
    setModalOpen(false);
    setVehicleOpen(false);
    setSupplierOpen(false);
    setError('');
  };

  /**
   * Send this entry. On a repeated-record refusal, store the exact body and
   * show the confirm dialog. Confirming sends the same body once more with
   * the repeat allowed.
   */
  const sendEntry = async (body: Record<string, unknown>): Promise<unknown> => {
    setError('');
    setResult(null);
    setBusy(true);
    try {
      const res = await api<SpendResult>('/spending/entries', { method: 'POST', body });
      // Two-call invoice link (plan section 4b): the spend entry has no
      // invoiceId, so settle the bill afterwards via linkInvoice. The spend
      // itself is already saved - a failed link is reported, never hidden.
      let linkErr = '';
      if (invoiceId && res.pettyCash) {
        try {
          await api(`/petty-cash/${res.pettyCash.id}/link-invoice`, { method: 'POST', body: { invoiceId } });
        } catch (le) {
          linkErr = le instanceof Error ? le.message : 'Invoice link failed';
        }
      }
      setLinkError(linkErr);
      setDupBody(null);
      setDupMessage('');
      setResult(res);
      resetForm();
      setModalOpen(false);
      toast(linkErr ? 'Spend recorded, but the invoice was not linked. See the note above.' : 'Spend recorded');
      void loadEntries();
      return null;
    } catch (e) {
      if (isDuplicateError(e)) {
        setDupMessage(duplicateDialogText(e));
        setDupBody(body);
      } else {
        setError(e instanceof Error ? e.message : 'Failed to save');
      }
      return e;
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    const body: Record<string, unknown> = {
      date: form.date,
      description: form.description.trim() || undefined,
      payee: form.payee.trim() || undefined,
      paidFrom: form.paidFrom,
      // a fuel fill is charged to the car, not to an asset - never send both
      assetId: logVehicleExpense ? undefined : form.assetId || undefined,
      accountId: form.accountId || undefined,
      supplierId: supplierId || undefined,
    };
    if (logFuel && form.vehicleId) {
      body.fuel = {
        vehicleId: form.vehicleId,
        litres: form.litres === '' ? undefined : Number(form.litres),
        odometerKm: form.odometerKm === '' ? undefined : Number(form.odometerKm),
      };
    }
    if (logRepair && form.vehicleId) {
      body.repair = {
        vehicleId: form.vehicleId,
        odometerKm: form.odometerKm === '' ? undefined : Number(form.odometerKm),
      };
    }
    if (usingStock) {
      body.stockLines = stockLines;
    } else if (usingPurchase) {
      body.purchaseLines = purchaseLines;
      if (amount > 0) body.amount = amount;
    } else {
      body.amount = amount;
      if (!logVehicleExpense) body.costKind = form.costKind;
    }
    if (logService && form.assetId && !logVehicleExpense) {
      body.maintenance = {
        type: form.serviceType,
        problem: form.problem.trim() || undefined,
        workDone: form.workDone.trim() || undefined,
        nextDueDate: form.nextDueDate || undefined,
      };
    }
    void sendEntry(body);
  };

  /** Confirm path: send the stored body once more, with the repeat allowed. */
  const resubmitDuplicate = async () => {
    if (!dupBody) return;
    const err = await sendEntry({ ...dupBody, allowDuplicate: true });
    // a repeat refusal updates the dialog text; any other error stays in the dialog
    if (err && !isDuplicateError(err)) throw err;
  };

  // Field-level validation — each message is shown under its own field.
  const dateError = !form.date ? 'Pick the date.' : '';
  const amountError = !usingStock && !usingPurchase && amountTouched && !(amount > 0)
    ? 'Amount must be more than 0.'
    : '';
  const vehicleError = logVehicleExpense && !form.vehicleId ? 'Pick the vehicle to continue.' : '';
  const litresError = logFuel && form.litres !== '' && (!Number.isFinite(litres) || litres <= 0)
    ? 'Litres must be more than 0.'
    : '';
  const odometerError = odometerBlocked
    ? `Lower than the last fuel fill (${lastFill?.odometerKm.toLocaleString()} km on ${lastFillDay}). Record spend is blocked until the reading is at least that.`
    : '';
  const assetError = usingStock && !form.assetId ? 'Pick the asset these items go to.' : '';

  const ready = !!form.date
    && (logVehicleExpense
      ? !!form.vehicleId && amount > 0
      : form.assetId
        ? usingStock || amount > 0
        : !usingStock && amount > 0)
    && !invoiceOver && !odometerBlocked;

  /** Why Record spend is still disabled — field errors speak for themselves. */
  const hasFieldError = !!dateError || !!amountError || !!vehicleError || !!litresError || !!odometerError || !!assetError || invoiceOver;
  const missing = !ready
    ? hasFieldError
      ? 'Complete the highlighted fields.'
      : logVehicleExpense
        ? 'Enter the amount spent.'
        : 'Enter an amount, or add stock from the store below.'
    : '';

  // Unsaved-data check for the shared Modal discard guard (covers presets and line lists too).
  const empty = emptyForm();
  const formHasData = modalOpen && (
    Object.keys(empty).some((k) => String((form as Record<string, unknown>)[k] ?? '') !== String((empty as Record<string, unknown>)[k] ?? '')) ||
    preset !== 'general' || stockLines.length > 0 || purchaseLines.length > 0 ||
    supplierId !== '' || invoiceId !== '' ||
    buy.itemId !== '' || buy.quantity !== 1 || buy.unitPrice !== '' ||
    pick.itemId !== '' || pick.quantity !== 1
  );

  /** Live preview of exactly what this entry will write. */
  const summary: string[] = [];
  if (usingStock) {
    summary.push(`Stock issue — ${stockLines.reduce((s, l) => s + l.quantity, 0)} item(s)${asset ? ` to ${asset.assetCode}` : ''}`);
  } else if (usingPurchase) {
    summary.push(`Purchase into the store — ${purchaseTotal.toLocaleString()} ${currency}`);
    if (form.paidFrom === 'PETTY_CASH') summary.push('Petty cash expense');
  } else if (amount > 0) {
    summary.push(form.paidFrom === 'PETTY_CASH' ? `Petty cash expense — ${amount.toLocaleString()} ${currency}` : `${amount.toLocaleString()} ${currency} (already paid)`);
  }
  if (logFuel && form.vehicleId) {
    summary.push(`Fuel fill${litres > 0 ? ` — ${litres.toLocaleString()} L` : ''} for ${vehicle?.vehicleNo ?? 'the car'}${form.odometerKm ? ` @ ${Number(form.odometerKm).toLocaleString()} km` : ''}`);
  } else if (logRepair && form.vehicleId) {
    summary.push(`Vehicle repair for ${vehicle?.vehicleNo ?? 'the car'}${form.odometerKm ? ` @ ${Number(form.odometerKm).toLocaleString()} km` : ''}`);
  } else if (form.assetId && amount > 0 && !logVehicleExpense && !usingStock && !usingPurchase) {
    summary.push(`Asset cost (${form.costKind}) on ${asset?.assetCode ?? 'the asset'}`);
  }
  if (logService && form.assetId && !logFuel) summary.push('Service log (no extra cost)');
  if (pickedBill && !usingStock && !usingPurchase) summary.push(`Link invoice ${pickedBill.invoiceNumber} as paid`);

  const dupAny = dupBody as any;
  const dupVehicleId = dupAny?.fuel?.vehicleId ?? dupAny?.repair?.vehicleId ?? null;
  const dupVehicle = dupVehicleId ? vehicles.find((v) => v.id === dupVehicleId) ?? null : null;
  const dupKind = dupAny?.fuel ? 'fuel fill' : dupAny?.repair ? 'repair' : null;
  const dupTitle = dupMessage.startsWith('This service record is already on file')
    ? 'This service record is already on file'
    : dupMessage.startsWith('This repair is already on file')
      ? 'This repair is already on file'
      : dupMessage.startsWith('This fuel fill is already on file')
        ? 'This fuel fill is already on file'
        : 'This spend is already on file';

  return (
    <>
      <PageHeader
        title="Administration Spend"
        subtitle="One entry writes the money, the machine or car it was for, and its service record — nothing typed twice"
        actions={canWrite ? <Button onClick={openModal}>+ Add Spend Entry</Button> : undefined}
      />

      {error && !modalOpen && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
      )}

      {linkError && (
        <div role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Spend recorded, but the invoice was not linked: {linkError} Link it from the Petty Cash page instead.
        </div>
      )}

      {result && (
        <div className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3">
          <h3 className="font-semibold text-emerald-900 mb-1.5 flex items-center gap-2">
            <span aria-hidden="true" className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-600 text-[11px] font-bold text-white">✓</span>
            Recorded
          </h3>
          <ul className="text-sm text-emerald-900/90 space-y-1 pl-7">
            {result.vehicleExpense && (result.vehicleExpense.type === 'REPAIR'
              ? <li>Vehicle repair — {Number(result.vehicleExpense.amount).toLocaleString()} {currency}</li>
              : <li>Fuel fill — {result.vehicleExpense.litres != null ? `${Number(result.vehicleExpense.litres).toLocaleString()} L · ` : ''}{Number(result.vehicleExpense.amount).toLocaleString()} {currency}</li>)}
            {result.pettyCash && <li>Petty cash EXPENSE <span className="font-mono font-medium">{result.pettyCash.code}</span> — {Number(result.pettyCash.amount).toLocaleString()} {currency}</li>}
            {result.assetCost && <li>Asset cost row — {result.assetCost.kind}, {Number(result.assetCost.amount).toLocaleString()} {currency}</li>}
            {result.maintenance && <li>Service log <span className="font-mono font-medium">{result.maintenance.code}</span></li>}
            {result.purchases?.map((p) => (
              <li key={`buy-${p.itemCode}`}>{p.itemCode} — {p.quantity} bought, {p.balanceAfter} in the store</li>
            ))}
            {result.stock.map((s) => (
              <li key={s.itemCode}>{s.itemCode} — {s.quantity} issued, {s.balanceAfter} left in the store</li>
            ))}
            {!result.pettyCash && !result.assetCost && !result.maintenance && !result.vehicleExpense && result.stock.length === 0 && (
              <li className="text-gray-500">Nothing was written — check the entry.</li>
            )}
          </ul>
        </div>
      )}

      <Card className="p-4 sm:p-5">
        <div className="mb-4 rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-xs text-blue-900">
          This is the one place to record office spending. Petty Cash, Maintenance,
          Assets and Inventory now point here — entering the same bill twice counts
          the money twice.
        </div>
        {!canWrite && (
          <p className="text-sm text-gray-500">
            You can view the entries below. To record a spend you need petty cash,
            asset or fleet rights (pettycash.manage, assets.manage or fleet.manage).
          </p>
        )}
        {!canReadEntries && (
          <p className="text-sm text-gray-500">
            You do not have permission to view the entry list (pettycash.read).
          </p>
        )}
      </Card>

      {canReadEntries && (
        <Card className="mt-4 p-4">
          <div className="flex flex-wrap gap-1 border-b border-gray-200 mb-4">
            {(['pettycash','fuel','repair','service','stock'] as const).map((k) => (
              <button key={k} className={`px-4 py-2 text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors ${listTab === k ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`} onClick={() => setListTab(k)}>
                {k === 'pettycash' ? 'Petty Cash' : k === 'fuel' ? 'Fuel fills' : k === 'repair' ? 'Vehicle repairs' : k === 'service' ? 'Service logs' : 'Stock spending'}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3">
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">From</label>
              <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1">To</label>
              <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </div>
            <div className="flex items-end gap-2">
              <Button variant="ghost" disabled={!from && !to} onClick={() => { setFrom(''); setTo(''); }}>Clear dates</Button>
            </div>
          </div>
          {listTab === 'pettycash' && entriesError && (
            <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{entriesError}</div>
          )}
          {listTab === 'pettycash' && (<Table head={['CODE', 'DATE', 'AMOUNT', 'PAYEE', 'DESCRIPTION', 'ACCOUNT', 'RECORDED BY']}>
            {entriesLoading ? (
              <tr><td colSpan={7}><Empty label="Loading..." /></td></tr>
            ) : entries.length === 0 ? (
              <tr><td colSpan={7}><Empty label="No spend entries in this range" /></td></tr>
            ) : entries.map((t) => (
              <tr key={t.id} className="hover:bg-gray-50/60">
                <td className="px-4 py-2.5 font-medium text-gray-900">{t.code}</td>
                <td className="px-4 py-2.5">{new Date(t.date).toISOString().slice(0, 10)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-medium text-red-700">-{Number(t.amount).toLocaleString()} {currency}</td>
                <td className="px-4 py-2.5">
                  {t.payee ?? '—'}
                  {t.invoice && (
                    <div className="text-xs text-gray-500 whitespace-nowrap" title={t.payment ? `paid as ${t.payment.paymentNumber}` : undefined}>
                      → {t.invoice.invoiceNumber}{t.payment ? ` · ${t.payment.paymentNumber}` : ''}
                    </div>
                  )}
                </td>
                <td className="px-4 py-2.5 max-w-[280px] truncate" title={t.description ?? ''}>{t.description ?? '—'}</td>
                <td className="px-4 py-2.5">{t.account ? `${t.account.code ?? ''} ${t.account.name}` : '—'}</td>
                <td className="px-4 py-2.5 text-gray-500">{t.createdBy?.fullName || t.createdBy?.username || '—'}</td>
              </tr>
            ))}
          </Table>
          )}
          {listTab === 'pettycash' && (
          <p className="text-[11px] text-gray-600 mt-2 leading-tight">
            To correct a row, delete it on the Petty Cash page (audited, with a reason) and re-enter it here — there is no delete button on this list.
          </p>
          )}

          {listTab === 'fuel' && (
            <>
              {fuelError && <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{fuelError}</div>}
              <Table head={['VEHICLE', 'DATE', 'LITRES', 'AMOUNT', 'ODOMETER', 'KM/L (PREV FILL)', 'RECORDED BY', 'PC CODE', 'INVOICE', '']}>
                {fuelLoading ? (
                  <tr><td colSpan={10}><Empty label="Loading..." /></td></tr>
                ) : fuelFills.length === 0 ? (
                  <tr><td colSpan={10}><Empty label="No fuel fills" /></td></tr>
                ) : fuelFills.map((f: any) => (
                  <tr key={f.id} className="hover:bg-gray-50/60">
                    <td className="px-4 py-2.5">{f.vehicleNo ?? f.vehicleId}</td>
                    <td className="px-4 py-2.5">{new Date(f.expenseDate).toISOString().slice(0, 10)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{f.litres != null ? Number(f.litres).toLocaleString() : '—'}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{Number(f.amount).toLocaleString()} {currency}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{f.odometerKm != null ? Number(f.odometerKm).toLocaleString() : '—'}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{f.prevKmPerLitre != null ? Number(f.prevKmPerLitre).toFixed(2) : '—'}</td>
                    <td className="px-4 py-2.5">{f.recordedBy ?? '—'}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{f.pettyCash?.code ?? pcCodeOf(f.description) ?? '—'}</td>
                    <td className="px-4 py-2.5 text-xs">{f.pettyCash?.invoice?.invoiceNumber ?? '—'}</td>
                    <td className="px-4 py-2.5 text-right">
                      {canDeleteVehicleExpense && (
                        <Button
                          variant="danger"
                          ariaLabel={`Delete fuel fill for ${f.vehicleNo ?? f.vehicleId} on ${new Date(f.expenseDate).toISOString().slice(0, 10)}`}
                          onClick={() => setDeleteTarget({ id: f.id, kind: 'fuel', vehicleLabel: f.vehicleNo ?? f.vehicleId, date: f.expenseDate, amount: Number(f.amount), description: f.description ?? null, pcCode: pcCodeOf(f.description), pettyCash: f.pettyCash ?? null })}
                        >Delete</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
            </>
          )}

          {listTab === 'repair' && (
            <>
              {repairError && <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{repairError}</div>}
              <Table head={['VEHICLE', 'DATE', 'AMOUNT', 'ODOMETER', 'DESCRIPTION', 'RECORDED BY', 'PC CODE', 'INVOICE', '']}>
                {repairLoading ? (
                  <tr><td colSpan={9}><Empty label="Loading..." /></td></tr>
                ) : repairRows.length === 0 ? (
                  <tr><td colSpan={9}><Empty label="No vehicle repairs" /></td></tr>
                ) : repairRows.map((r: any) => (
                  <tr key={r.id} className="hover:bg-gray-50/60">
                    <td className="px-4 py-2.5">{r.vehicleNo ?? r.vehicleId}</td>
                    <td className="px-4 py-2.5">{new Date(r.expenseDate).toISOString().slice(0, 10)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{Number(r.amount).toLocaleString()} {currency}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{r.odometerKm != null ? Number(r.odometerKm).toLocaleString() : '—'}</td>
                    <td className="px-4 py-2.5 max-w-[280px] truncate" title={r.description ?? ''}>{r.description ?? '—'}</td>
                    <td className="px-4 py-2.5">{r.recordedBy ?? '—'}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{r.pettyCash?.code ?? pcCodeOf(r.description) ?? '—'}</td>
                    <td className="px-4 py-2.5 text-xs">{r.pettyCash?.invoice?.invoiceNumber ?? '—'}</td>
                    <td className="px-4 py-2.5 text-right">
                      {canDeleteVehicleExpense && (
                        <Button
                          variant="danger"
                          ariaLabel={`Delete repair for ${r.vehicleNo ?? r.vehicleId} on ${new Date(r.expenseDate).toISOString().slice(0, 10)}`}
                          onClick={() => setDeleteTarget({ id: r.id, kind: 'repair', vehicleLabel: r.vehicleNo ?? r.vehicleId, date: r.expenseDate, amount: Number(r.amount), description: r.description ?? null, pcCode: pcCodeOf(r.description), pettyCash: r.pettyCash ?? null })}
                        >Delete</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
            </>
          )}

          {listTab === 'service' && (
            <>
              {maintError && <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{maintError}</div>}
              <Table head={['CODE', 'DATE', 'ASSET', 'TYPE', 'COST', 'RECORDED BY']}>
                {maintLoading ? (
                  <tr><td colSpan={6}><Empty label="Loading..." /></td></tr>
                ) : maintRecords.length === 0 ? (
                  <tr><td colSpan={6}><Empty label="No service records" /></td></tr>
                ) : maintRecords.map((m: any) => (
                  <tr key={m.id} className="hover:bg-gray-50/60">
                    <td className="px-4 py-2.5 font-medium text-gray-900">{m.code ?? m.id}</td>
                    <td className="px-4 py-2.5">{new Date(m.date).toISOString().slice(0, 10)}</td>
                    <td className="px-4 py-2.5">{m.asset?.assetCode ?? '—'}</td>
                    <td className="px-4 py-2.5">{m.type ?? '—'}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{m.costTotal != null ? Number(m.costTotal).toLocaleString() : (Number(m.costParts || 0) + Number(m.costLabor || 0) + Number(m.costOther || 0)).toLocaleString()} {currency}</td>
                    <td className="px-4 py-2.5 text-gray-500">{m.createdBy?.username || '—'}</td>
                  </tr>
                ))}
              </Table>
            </>
          )}

          {listTab === 'stock' && (
            <>
              {stockError && <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{stockError}</div>}
              {stockLoading ? (
                <Empty label="Loading..." />
              ) : !stockSpending ? (
                <Empty label="No stock spending data" />
              ) : (
                <>
                  <Table head={['CODE', 'ITEM', 'UNIT', 'QTY', 'COST', 'AVG / UNIT']}>
                    {(stockSpending.items ?? []).length === 0 ? (
                      <tr><td colSpan={6}><Empty label="No purchases in this period" /></td></tr>
                    ) : (
                      <>
                        {(stockSpending.items ?? []).map((it: any) => (
                          <tr key={it.itemId ?? it.code} className="hover:bg-gray-50/60">
                            <td className="px-4 py-2.5 font-medium text-gray-900">{it.code}</td>
                            <td className="px-4 py-2.5">{it.name}</td>
                            <td className="px-4 py-2.5">{it.unit}</td>
                            <td className="px-4 py-2.5 text-right tabular-nums">{Number(it.qty).toLocaleString()}</td>
                            <td className="px-4 py-2.5 text-right tabular-nums">{Number(it.cost).toLocaleString()} {currency}</td>
                            <td className="px-4 py-2.5 text-right tabular-nums">{it.avgUnitPrice != null ? Number(it.avgUnitPrice).toLocaleString() : '—'}</td>
                          </tr>
                        ))}
                        <tr className="font-semibold bg-gray-50">
                          <td className="px-4 py-2.5" colSpan={3}>Total</td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{Number((stockSpending.items ?? []).reduce((s: any, i: any) => s + Number(i.qty || 0), 0)).toLocaleString()}</td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{Number(stockSpending.total ?? 0).toLocaleString()} {currency}</td>
                          <td className="px-4 py-2.5" />
                        </tr>
                      </>
                    )}
                  </Table>
                  {(stockSpending.suppliers ?? []).length > 0 && (
                    <>
                      <h3 className="text-sm font-semibold text-gray-700 mt-4 mb-2">By supplier</h3>
                      <Table head={['SUPPLIER', 'QTY', 'COST', 'AVG / UNIT']}>
                        {(stockSpending.suppliers ?? []).map((s: any, idx: number) => (
                          <tr key={idx} className="hover:bg-gray-50/60">
                            <td className="px-4 py-2.5">{s.supplier ?? '—'}</td>
                            <td className="px-4 py-2.5 text-right tabular-nums">{Number(s.qty).toLocaleString()}</td>
                            <td className="px-4 py-2.5 text-right tabular-nums">{Number(s.cost).toLocaleString()} {currency}</td>
                            <td className="px-4 py-2.5 text-right tabular-nums">{s.avgUnitPrice != null ? Number(s.avgUnitPrice).toLocaleString() : '—'}</td>
                          </tr>
                        ))}
                      </Table>
                    </>
                  )}
                </>
              )}
            </>
          )}
        </Card>
      )}

      {modalOpen && (
        <Modal
          title="Add Spend Entry"
          onClose={closeModal}
          dirty={formHasData}
          error={error || null}
          xl
          footer={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {!ready && missing && <span role="status" className="text-xs text-gray-500 mr-auto">{missing}</span>}
              <Button variant="ghost" disabled={busy || !formHasData} onClick={() => setClearConfirm(true)}>Clear</Button>
              <Button variant="ghost" disabled={busy} onClick={closeModal}>Cancel</Button>
              <Button disabled={!ready || busy} onClick={submit}>
                {busy ? 'Saving…' : 'Record spend'}
              </Button>
            </div>
          }
        >
          {clearConfirm && (
            <ConfirmDialog
              title="Clear this entry?"
              description="All typed fields and added lines will be removed."
              confirmLabel="Clear form"
              cancelLabel="Keep editing"
              variant="danger"
              onConfirm={resetForm}
              onClose={() => setClearConfirm(false)}
            />
          )}
          {dupBody && (
            <ConfirmDialog
              title={dupTitle}
              description={
                <div className="space-y-2">
                  <p>{dupMessage}</p>
                  {(dupKind || dupVehicle || dupAny?.date || typeof dupAny?.amount === 'number' || dupAny?.description) && (
                    <ul className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 space-y-0.5">
                      {dupKind && <li>Type: Vehicle {dupKind}</li>}
                      {dupVehicle && <li>Vehicle: {dupVehicle.vehicleNo} · {dupVehicle.brandModel}</li>}
                      {dupAny?.date && <li>Date: {String(dupAny.date)}</li>}
                      {typeof dupAny?.amount === 'number' && <li>Amount: {dupAny.amount.toLocaleString()} {currency}</li>}
                      {dupAny?.description && <li>Description: {String(dupAny.description)}</li>}
                    </ul>
                  )}
                </div>
              }
              confirmLabel="Record it again"
              onConfirm={resubmitDuplicate}
              onClose={() => { setDupBody(null); setDupMessage(''); }}
            />
          )}
          <div className="mb-4">
            <p className="text-sm font-medium text-gray-700 mb-1.5">What kind of spend is this?</p>
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map((p) => {
                const unavailable = (p.id === 'fuel' || p.id === 'repair') && !canLogVehicle;
                return (
                  <button
                    key={p.id}
                    type="button"
                    disabled={unavailable}
                    aria-pressed={preset === p.id}
                    title={unavailable ? 'Needs fleet read rights and at least one vehicle on file.' : undefined}
                    onClick={() => applyPreset(p.id)}
                    className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${unavailable ? 'cursor-not-allowed border-gray-200 bg-gray-50 text-gray-300' : preset === p.id ? 'border-gold/70 bg-gold/10 text-gray-900' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] leading-tight text-gray-600 mt-1.5">{PRESETS.find((p) => p.id === preset)?.hint}</p>
            {!canLogVehicle && (
              <p className="text-[11px] leading-tight text-gray-600 mt-1">
                Vehicle fuel fill and Vehicle repair need fleet read rights and at least one vehicle on file.
              </p>
            )}
          </div>

        <Step n={1} title="The money" hint="what left the office, and from where">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <FieldLabel required htmlFor="spend-date">Date</FieldLabel>
              <Input id="spend-date" type="date" value={form.date} error={dateError || undefined} onChange={(e) => setForm({ ...form, date: e.target.value })} />
            </div>
            <div className="md:col-span-2">
              <FieldLabel htmlFor="spend-description">What was it for?</FieldLabel>
              <Input
                id="spend-description"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="e.g. Toner drum replacement, 2nd floor printer"
              />
            </div>
            <div
              className="relative"
              onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSupplierOpen(false); }}
            >
              <FieldLabel htmlFor="spend-payee">Paid to</FieldLabel>
              <Input
                id="spend-payee"
                role="combobox"
                aria-expanded={supplierOpen}
                aria-controls="spend-supplier-list"
                aria-autocomplete="list"
                aria-haspopup="listbox"
                aria-activedescendant={supplierActiveIndex >= 0 ? `spend-supplier-opt-${supplierMatches[supplierActiveIndex].id}` : undefined}
                autoComplete="off"
                value={form.payee}
                placeholder="Supplier / person"
                onFocus={() => {
                  if (canPickSupplier && suppliers.length > 0) {
                    setSupplierOpen(true);
                    setSupplierActive(0);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && supplierOpen) {
                    e.stopPropagation();
                    e.preventDefault();
                    setSupplierOpen(false);
                    return;
                  }
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    if (!supplierOpen) {
                      if (canPickSupplier && suppliers.length > 0) {
                        e.preventDefault();
                        setSupplierOpen(true);
                        setSupplierActive(e.key === 'ArrowDown' ? 0 : Math.max(supplierMatches.length - 1, 0));
                      }
                      return;
                    }
                    e.preventDefault();
                    if (supplierMatches.length === 0) return;
                    setSupplierActive((i) => {
                      const cur = Math.min(Math.max(i, 0), supplierMatches.length - 1);
                      return e.key === 'ArrowDown'
                        ? (cur + 1) % supplierMatches.length
                        : (cur - 1 + supplierMatches.length) % supplierMatches.length;
                    });
                    return;
                  }
                  if (e.key === 'Enter' && supplierActiveIndex >= 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    pickSupplier(supplierMatches[supplierActiveIndex]);
                  }
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  setForm((f) => ({ ...f, payee: val }));
                  setSupplierOpen(canPickSupplier && suppliers.length > 0);
                  setSupplierActive(0);
                  if (supplierId) {
                    const chosen = suppliers.find((x) => x.id === supplierId);
                    if (!chosen || chosen.name !== val) setSupplierId('');
                  }
                }}
              />
              {supplierOpen && canPickSupplier && suppliers.length > 0 && (
                <div id="spend-supplier-list" role="listbox" className="absolute left-0 right-0 top-full z-20 mt-1 max-h-48 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg divide-y divide-gray-100">
                  {supplierMatches.length === 0 ? (
                    <div className="px-3 py-2 text-xs text-gray-600">No supplier matches. Keep typing to use this name.</div>
                  ) : supplierMatches.map((s, i) => (
                    <button
                      key={s.id}
                      id={`spend-supplier-opt-${s.id}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={supplierId === s.id}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setSupplierActive(i)}
                      onClick={() => pickSupplier(s)}
                      className={`w-full text-left px-3 py-2 text-sm hover:bg-yellow-50 ${supplierActiveIndex === i || supplierId === s.id ? 'bg-yellow-50' : ''} ${supplierId === s.id ? 'font-medium' : ''}`}
                    >
                      {s.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mt-3">
            <div>
              <FieldLabel htmlFor="spend-paid-from">Money came from</FieldLabel>
              <Select id="spend-paid-from" value={form.paidFrom} onChange={(e) => setForm({ ...form, paidFrom: e.target.value })} disabled={usingStock}>
                <option value="PETTY_CASH">Petty cash</option>
                <option value="OTHER">Already paid (just record it)</option>
              </Select>
              {usingStock && <p className="text-[11px] leading-tight text-gray-600 mt-1">Store stock was paid for when it was bought — no money now.</p>}
            </div>
            <div>
              <FieldLabel required={!usingStock && !usingPurchase} htmlFor="spend-amount">Amount ({currency})</FieldLabel>
              <NumberField
                id="spend-amount"
                min={0}
                value={form.amount === '' ? null : amount}
                disabled={usingStock}
                error={amountError || undefined}
                onBlur={() => setAmountTouched(true)}
                onChange={(n) => setForm({ ...form, amount: String(n) })}
                placeholder={usingStock ? 'stock, not money' : usingPurchase ? 'optional — lines price it' : '0'}
              />
            </div>
            <div className="md:col-span-2">
              <FieldLabel htmlFor="spend-account">Budget account</FieldLabel>
              <Select id="spend-account" value={form.accountId} onChange={(e) => setForm({ ...form, accountId: e.target.value })}>
                <option value="">— none —</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} · ${a.name}` : a.name}</option>)}
              </Select>
              <p className="text-[11px] leading-tight text-gray-600 mt-1">Without an account the spend stays out of the month's budget.</p>
            </div>
          </div>

          {canSeeBills && (preset === 'general' || preset === 'fuel' || preset === 'repair' || preset === 'service') && (
            <div className="mt-3">
              <FieldLabel htmlFor="spend-invoice">Invoice paid (optional)</FieldLabel>
              <Select
                id="spend-invoice"
                value={invoiceId}
                disabled={form.paidFrom !== 'PETTY_CASH'}
                error={invoiceOver ? `More than the outstanding balance on ${pickedBill?.invoiceNumber} (${Number(pickedBill?.balance).toLocaleString()} ${currency}) — record a separate entry per instalment.` : undefined}
                onChange={(e) => {
                  const id = e.target.value;
                  const bill = bills.find((b) => b.id === id);
                  setInvoiceId(id);
                  if (bill) {
                    setSupplierId(bill.supplier.id);
                    setForm((f) => ({ ...f, payee: bill.supplier.name }));
                    setSupplierOpen(false);
                  }
                }}
              >
                <option value="">— none (ordinary expense) —</option>
                {bills.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.invoiceNumber} · {b.supplier.name} · balance {Number(b.balance).toLocaleString()}
                  </option>
                ))}
              </Select>
              <p className="text-[11px] leading-tight text-gray-600 mt-1">
                {form.paidFrom !== 'PETTY_CASH'
                  ? 'Invoice link needs petty cash money — choose Petty cash above.'
                  : 'Linking marks the bill paid with this petty-cash expense. The supplier must match the payee.'}
              </p>
            </div>
          )}
        </Step>

        {/* --------------------------------------------- 2 · what it was for */}
        <Step n={2} title="What it was for" hint="a machine, or a vehicle cost — pick one">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="md:col-span-2">
              <FieldLabel required={usingStock} htmlFor="spend-asset">Asset (optional)</FieldLabel>
              <Select id="spend-asset" value={form.assetId} disabled={usingPurchase || logVehicleExpense} error={assetError || undefined} onChange={(e) => setForm({ ...form, assetId: e.target.value })}>
                <option value="">— none —</option>
                {assets.map((a) => <option key={a.id} value={a.id}>{a.assetCode} · {a.name}</option>)}
              </Select>
              {logVehicleExpense
                ? <p className="text-[11px] leading-tight text-gray-600 mt-1">{logRepair ? 'A repair goes on the car below, not on an asset.' : 'A fuel fill goes on the car below, not on an asset.'}</p>
                : usingPurchase
                  ? <p className="text-[11px] leading-tight text-gray-600 mt-1">Store purchases are not charged to an asset.</p>
                  : null}
            </div>
            <div>
              <FieldLabel htmlFor="spend-cost-kind">Kind of spend</FieldLabel>
              <Select
                id="spend-cost-kind"
                value={form.costKind}
                disabled={usingStock || usingPurchase || logVehicleExpense || !form.assetId}
                onChange={(e) => setForm({ ...form, costKind: e.target.value })}
              >
                {COST_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
              </Select>
            </div>
          </div>

          {!form.assetId && amount > 0 && !logVehicleExpense && !usingStock && !usingPurchase && (
            <p className="text-xs text-gray-500 mt-2">
              No asset chosen — the money goes to petty cash only. Pick a machine to put it on its cost history.
            </p>
          )}

          {/* vehicle fuel fill / repair — one entry writes the money AND the car record */}
          {logVehicleExpense && (
            <div className="mt-4 rounded-lg border border-gold/70 bg-gold/5 p-3 transition-colors">
              <p className="text-sm font-medium text-gray-700">
                {logRepair ? 'Repair for a vehicle' : 'Fuel fill for a vehicle'}{' '}
                <span className="text-xs font-normal text-gray-600">no trip needed — writes the petty cash expense and the car's {logRepair ? 'repair' : 'fuel'} record together</span>
              </p>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mt-3">
                <div
                  className="relative"
                  onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setVehicleOpen(false); }}
                >
                  <FieldLabel required htmlFor="spend-vehicle">Vehicle</FieldLabel>
                  <Input
                    id="spend-vehicle"
                    role="combobox"
                    aria-expanded={vehicleOpen}
                    aria-controls="spend-vehicle-list"
                    aria-autocomplete="list"
                    aria-haspopup="listbox"
                    aria-activedescendant={vehicleActiveIndex >= 0 ? `spend-vehicle-opt-${vehicleMatches[vehicleActiveIndex].id}` : undefined}
                    autoComplete="off"
                    placeholder="Search vehicle no or model…"
                    value={vehicleQuery}
                    onFocus={(e) => {
                      setVehicleOpen(true);
                      const selectedIndex = vehicleMatches.findIndex((v) => v.id === form.vehicleId);
                      setVehicleActive(selectedIndex >= 0 ? selectedIndex : 0);
                      if (form.vehicleId) e.currentTarget.select();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && vehicleOpen) {
                        e.stopPropagation();
                        e.preventDefault();
                        setVehicleOpen(false);
                        return;
                      }
                      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        if (!vehicleOpen) {
                          e.preventDefault();
                          setVehicleOpen(true);
                          setVehicleActive(e.key === 'ArrowDown' ? 0 : Math.max(vehicleMatches.length - 1, 0));
                          return;
                        }
                        e.preventDefault();
                        if (vehicleMatches.length === 0) return;
                        setVehicleActive((i) => {
                          const cur = Math.min(Math.max(i, 0), vehicleMatches.length - 1);
                          return e.key === 'ArrowDown'
                            ? (cur + 1) % vehicleMatches.length
                            : (cur - 1 + vehicleMatches.length) % vehicleMatches.length;
                        });
                        return;
                      }
                      if (e.key === 'Enter' && vehicleActiveIndex >= 0) {
                        e.preventDefault();
                        e.stopPropagation();
                        pickVehicle(vehicleMatches[vehicleActiveIndex]);
                      }
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      setVehicleQuery(val);
                      setVehicleOpen(true);
                      setVehicleActive(0);
                      if (form.vehicleId && val !== (vehicle ? vehicleLabel(vehicle) : '')) {
                        setForm({ ...form, vehicleId: '' });
                      }
                    }}
                    error={vehicleError || undefined}
                  />
                  {vehicleOpen && (
                    <div id="spend-vehicle-list" role="listbox" className="absolute left-0 right-0 top-full z-20 mt-1 max-h-48 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg divide-y divide-gray-100">
                      {vehicleMatches.length === 0 ? (
                        <div className="px-3 py-2 text-xs text-amber-700">No vehicle matches “{vehicleQuery.trim()}”.</div>
                      ) : vehicleMatches.map((v, i) => (
                        <button
                          key={v.id}
                          id={`spend-vehicle-opt-${v.id}`}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={form.vehicleId === v.id}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setVehicleActive(i)}
                          onClick={() => pickVehicle(v)}
                          className={`w-full text-left px-3 py-2 text-sm hover:bg-yellow-50 ${vehicleActiveIndex === i || form.vehicleId === v.id ? 'bg-yellow-50' : ''} ${form.vehicleId === v.id ? 'font-medium' : ''}`}
                        >
                          {vehicleLabel(v)}
                        </button>
                      ))}
                    </div>
                  )}
                  {outOfServiceCount > 0 && (
                    <label className="mt-1 flex items-center gap-1.5 text-[11px] leading-tight text-gray-500">
                      <input type="checkbox" checked={showOutOfService} onChange={(e) => setShowOutOfService(e.target.checked)} />
                      Show out-of-service vehicles ({outOfServiceCount})
                    </label>
                  )}
                  {vehicle?.currentMileage != null && (
                    <p className="text-[11px] leading-tight text-gray-600 mt-1">On the clock now: {vehicle.currentMileage.toLocaleString()} km.</p>
                  )}
                  {form.vehicleId && lastFillLoading && (
                    <p className="text-[11px] leading-tight text-gray-600 mt-1">Checking the last fuel fill…</p>
                  )}
                  {form.vehicleId && !lastFillLoading && lastFill && lastFillDay && (
                    <p className="text-[11px] leading-tight text-gray-500 mt-1">
                      Last fuel fill: {lastFill.odometerKm.toLocaleString()} km on {lastFillDay}.
                    </p>
                  )}
                </div>
                {logFuel && (
                  <div>
                    <FieldLabel htmlFor="spend-litres">Litres</FieldLabel>
                    <NumberField
                      id="spend-litres"
                      min={0}
                      placeholder="e.g. 20"
                      value={form.litres === '' ? null : litres}
                      error={litresError || undefined}
                      onChange={(n) => setForm({ ...form, litres: String(n) })}
                      onEmpty={() => setForm({ ...form, litres: '' })}
                      describe="Optional — needed for price per litre and km/L."
                    />
                  </div>
                )}
                <div className={logFuel ? 'md:col-span-2' : 'md:col-span-3'}>
                  <FieldLabel htmlFor="spend-odometer">Odometer (km)</FieldLabel>
                  <NumberField
                    id="spend-odometer"
                    integer
                    min={0}
                    placeholder="e.g. 342030"
                    value={form.odometerKm === '' ? null : Number(form.odometerKm)}
                    error={odometerError || undefined}
                    onChange={(n) => setForm({ ...form, odometerKm: String(n) })}
                    onEmpty={() => setForm({ ...form, odometerKm: '' })}
                    describe={logRepair
                      ? 'Optional — the reading on the dash now. It is kept on the repair record; leave blank if you do not know it.'
                      : 'Optional — the reading on the dash now. The distance since the last fill and its km/L come from this; leave blank if you do not know it.'}
                  />
                  {logRepair && odometerBelowLast && lastFill && lastFillDay && (
                    <p className="text-xs text-amber-700 mt-1">
                      Lower than the last fuel fill ({lastFill.odometerKm.toLocaleString()} km on {lastFillDay}) — check the reading. It is still saved as typed.
                    </p>
                  )}
                </div>
                {logFuel && litres > 0 && amount > 0 && (
                  <p className="md:col-span-4 text-xs text-gray-600">
                    Price per litre: <span className="font-semibold text-gray-800">{Math.round(amount / litres).toLocaleString()} {currency}/L</span>
                  </p>
                )}
              </div>
            </div>
          )}
          {!logVehicleExpense && canLogVehicle && (
            <p className="mt-4 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500">
              Recording a vehicle fuel fill or repair? Choose the Vehicle fuel fill or Vehicle repair preset above.
            </p>
          )}
        </Step>

        {/* ------------------------------------------------ 3 · extra records */}
        {showExtraStep && (
        <Step n={3} title="Extra records" hint="only if this spend includes them">
          {/* service log */}
          {logService && (
            <>
              <p className="text-sm text-gray-700">Service log on that asset</p>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mt-3">
                <div>
                  <FieldLabel htmlFor="spend-service-type">Service type</FieldLabel>
                  <Select id="spend-service-type" value={form.serviceType} onChange={(e) => setForm({ ...form, serviceType: e.target.value })}>
                    {SERVICE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                  </Select>
                </div>
                <div>
                  <FieldLabel htmlFor="spend-problem">Problem</FieldLabel>
                  <Input id="spend-problem" value={form.problem} onChange={(e) => setForm({ ...form, problem: e.target.value })} />
                </div>
                <div>
                  <FieldLabel htmlFor="spend-work-done">Work done</FieldLabel>
                  <Input id="spend-work-done" value={form.workDone} onChange={(e) => setForm({ ...form, workDone: e.target.value })} />
                </div>
                <div>
                  <FieldLabel htmlFor="spend-next-due">Next service due</FieldLabel>
                  <Input id="spend-next-due" type="date" value={form.nextDueDate} onChange={(e) => setForm({ ...form, nextDueDate: e.target.value })} />
                </div>
              </div>
              <p className="text-[11px] leading-tight text-gray-600 mt-1.5">
                The service record carries no cost of its own — the money above is the cost, so it is counted once.
              </p>
            </>
          )}

          {/* bought into the store */}
          {preset === 'purchase' && (
            <div className="mt-5">
              <p className="text-sm font-medium text-gray-700">
                Bought into the store{' '}
                <span className="text-xs font-normal text-gray-600">(the stock rises; the money is the purchase, not an asset charge)</span>
              </p>
              {usingPurchase ? (
                <ul className="text-sm text-gray-700 space-y-1 mt-2 mb-2">
                  {purchaseLines.map((l) => {
                    const item = items.find((i) => i.id === l.itemId);
                    return (
                      <li key={l.itemId} className="flex items-center gap-3">
                        <span className="font-mono text-xs">{item?.code}</span>
                        <span>{item?.name}</span>
                        <span className="text-gray-500">{l.quantity} {item?.unit} @ {Number(l.unitPrice).toLocaleString()} {currency}</span>
                        <button
                          className="text-red-600 hover:underline text-xs"
                          onClick={() => setPurchaseLines(purchaseLines.filter((x) => x.itemId !== l.itemId))}
                        >
                          remove
                        </button>
                      </li>
                    );
                  })}
                  <li className="text-xs text-gray-500">
                    Purchase value: {purchaseTotal.toLocaleString()} {currency}
                  </li>
                </ul>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-5 gap-3 mt-2 items-end">
                  <div className="md:col-span-2">
                    <FieldLabel htmlFor="spend-purchase-item">Item</FieldLabel>
                    <Select id="spend-purchase-item" value={buy.itemId} onChange={(e) => setBuy({ ...buy, itemId: e.target.value })}>
                      <option value="">— choose an item —</option>
                      {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
                    </Select>
                  </div>
                  <div>
                    <FieldLabel htmlFor="spend-purchase-qty">Quantity</FieldLabel>
                    <NumberField id="spend-purchase-qty" integer min={1} value={buy.quantity} onChange={(n) => setBuy({ ...buy, quantity: n })} />
                  </div>
                  <div>
                    <FieldLabel htmlFor="spend-purchase-unit-price">Unit price ({currency})</FieldLabel>
                    <NumberField
                      id="spend-purchase-unit-price"
                      min={0}
                      placeholder="0"
                      value={buy.unitPrice === '' ? null : Number(buy.unitPrice)}
                      onChange={(n) => setBuy({ ...buy, unitPrice: String(n) })}
                      onEmpty={() => setBuy({ ...buy, unitPrice: '' })}
                    />
                  </div>
                  <div>
                    <Button variant="ghost" disabled={!buy.itemId || buy.quantity <= 0 || logFuel} onClick={addPurchase} className="w-full md:w-auto">Add purchase</Button>
                  </div>
                </div>
              )}
              {logFuel && !usingPurchase && (
                <p className="text-[11px] leading-tight text-gray-600 mt-1">Turn off the fuel fill above to buy stock instead — one entry does one job.</p>
              )}
            </div>
          )}

          {/* stock taken from the store */}
          {preset === 'issue' && (
            <div className="mt-5">
              <p className="text-sm font-medium text-gray-700">
                Stock taken from the store{' '}
                <span className="text-xs font-normal text-gray-600">(already paid for when it was bought — do not enter an amount)</span>
              </p>
              {usingStock ? (
                <ul className="text-sm text-gray-700 space-y-1 mt-2 mb-2">
                  {stockLines.map((l) => {
                    const item = items.find((i) => i.id === l.itemId);
                    return (
                      <li key={l.itemId} className="flex items-center gap-3">
                        <span className="font-mono text-xs">{item?.code}</span>
                        <span>{item?.name}</span>
                        <span className="text-gray-500">{l.quantity} {item?.unit} (stock {item?.balance})</span>
                        <button
                          className="text-red-600 hover:underline text-xs"
                          onClick={() => setStockLines(stockLines.filter((x) => x.itemId !== l.itemId))}
                        >
                          remove
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mt-2 items-end">
                  <div className="md:col-span-2">
                    <FieldLabel htmlFor="spend-stock-item">Item</FieldLabel>
                    <Select id="spend-stock-item" value={pick.itemId} onChange={(e) => setPick({ ...pick, itemId: e.target.value })}>
                      <option value="">— choose an item —</option>
                      {items.map((i) => (
                        <option key={i.id} value={i.id} disabled={i.balance <= 0}>
                          {i.code} · {i.name} ({i.balance} {i.unit})
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <FieldLabel htmlFor="spend-stock-qty">Quantity</FieldLabel>
                    <NumberField id="spend-stock-qty" integer min={1} value={pick.quantity} onChange={(n) => setPick({ ...pick, quantity: n })} />
                  </div>
                  <div>
                    <Button variant="ghost" disabled={!pick.itemId || !form.assetId} onClick={addLine} className="w-full md:w-auto">Add usage</Button>
                  </div>
                </div>
              )}
              {!form.assetId && !usingStock && (
                <p className="text-[11px] leading-tight text-gray-600 mt-1">Pick an asset above first — stock can only be issued to a named asset.</p>
              )}
            </div>
          )}
        </Step>
        )}

        {summary.length > 0 && (
          <p className="mt-6 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2 text-xs text-gray-600">
            <span className="font-semibold text-gray-700">Will record: </span>
            {summary.join('  ·  ')}
          </p>
        )}
        </Modal>
      )}

      {deleteTarget && (
        <VehicleExpenseDeleteDialog
          target={{
            id: deleteTarget.id,
            kind: deleteTarget.kind,
            vehicleLabel: deleteTarget.vehicleLabel,
            date: deleteTarget.date,
            amount: deleteTarget.amount,
            description: deleteTarget.description,
            pettyCash: deleteTarget.pettyCash,
            pcCode: deleteTarget.pcCode,
          }}
          currency={currency}
          canOpenPettyCash={canReadEntries || canSpend}
          onClose={() => setDeleteTarget(null)}
          onConfirm={async (note) => {
            await api(`/fleet/vehicle-expenses/${deleteTarget.id}`, { method: 'DELETE', body: { reason: note } });
            // P1-10: the server may have lowered currentMileage — refresh the picker
            if (canFleet) {
              try { setVehicles(await api<VehicleOption[]>('/fleet/vehicles')); } catch { /* keep the old list */ }
            }
            if (deleteTarget.kind === 'fuel') void loadFuelFills();
            else void loadRepairs();
            setDeleteTarget(null);
          }}
        />
      )}
    </>
  );
}
