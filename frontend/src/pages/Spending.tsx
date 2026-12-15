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
import { useEffect, useState } from 'react';
import { api, hasPermission } from '../api';
import { PageHeader, Card, Button, Input, Select, Empty } from '../components/ui';
import { usePrCurrency } from '../util/pricing';

interface AssetOption { id: string; assetCode: string; name: string }
interface VehicleOption { id: string; vehicleNo: string; brandModel: string; currentMileage?: number }
interface ItemOption { id: string; code: string; name: string; unit: string; balance: number }

interface SpendResult {
  pettyCash: { id: string; code: string; amount: string } | null;
  assetCost: { id: string; kind: string; amount: string } | null;
  maintenance: { id: string; code: string } | null;
  stock: { itemCode: string; quantity: number; balanceAfter: number }[];
  purchases: { itemCode: string; quantity: number; balanceAfter: number }[];
  fuelFill: { id: string; vehicleId: string; amount: string; litres: string | null } | null;
  total: number;
}

const COST_KINDS = ['SERVICE', 'REPAIR', 'PART', 'CONSUMABLE', 'PURCHASE', 'OTHER'];
const SERVICE_TYPES = ['CORRECTIVE', 'PREVENTIVE', 'INSPECTION', 'WARRANTY_SERVICE', 'EMERGENCY'];

const today = () => new Date().toISOString().slice(0, 10);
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
  logFuel: false,
  costKind: 'SERVICE',
  accountId: '',
  logService: false,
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
        {hint && <span className="text-xs text-gray-400">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function FieldLabel({ children, required }: { children: React.ReactNode; required?: boolean }) {
  return (
    <label className="block text-xs font-medium text-gray-500 mb-1">
      {children}
      {required && <span className="text-red-500"> *</span>}
    </label>
  );
}

export default function Spending() {
  const currency = usePrCurrency();
  const canSpend = hasPermission('pettycash.manage');
  const canAssets = hasPermission('assets.manage');
  const canStock = hasPermission('inventory.manage');
  const canFleet = hasPermission('fleet.read');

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
  const [error, setError] = useState('');
  const [result, setResult] = useState<SpendResult | null>(null);

  useEffect(() => {
    void (async () => {
      if (canAssets) {
        try { setAssets(await api<AssetOption[]>('/assets')); } catch { /* no assets.read → free-text stays out */ }
      }
      if (canFleet) {
        try { setVehicles(await api<VehicleOption[]>('/fleet/vehicles')); } catch { /* no fleet.read → no fuel form */ }
      }
      if (canStock) {
        try { setItems(await api<ItemOption[]>('/inventory/items')); } catch { /* same */ }
        try { setAccounts(await api<{ id: string; code?: string | null; name: string }[]>('/procurement/accounts')); } catch { /* optional */ }
      }
    })();
  }, [canAssets, canStock, canFleet]);

  const usingStock = stockLines.length > 0;
  const usingPurchase = purchaseLines.length > 0;
  const amount = Number(form.amount || 0);
  const litres = Number(form.litres || 0);
  const vehicle = vehicles.find((v) => v.id === form.vehicleId) ?? null;
  const asset = assets.find((a) => a.id === form.assetId) ?? null;
  const purchaseTotal = purchaseLines.reduce((s, l) => s + Number(l.unitPrice) * l.quantity, 0);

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

  const submit = async () => {
    setError('');
    setResult(null);
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        date: form.date,
        description: form.description.trim() || undefined,
        payee: form.payee.trim() || undefined,
        paidFrom: form.paidFrom,
        // a fuel fill is charged to the car, not to an asset — never send both
        assetId: form.logFuel ? undefined : form.assetId || undefined,
      };
      if (form.logFuel && form.vehicleId) {
        body.fuel = {
          vehicleId: form.vehicleId,
          litres: form.litres === '' ? undefined : Number(form.litres),
          odometerKm: form.odometerKm === '' ? undefined : Number(form.odometerKm),
        };
      }
      body.accountId = form.accountId || undefined;
      if (usingStock) {
        body.stockLines = stockLines;
      } else if (usingPurchase) {
        body.purchaseLines = purchaseLines;
        if (amount > 0) body.amount = amount;
      } else {
        body.amount = amount;
        if (!form.logFuel) body.costKind = form.costKind;
      }
      if (form.logService && form.assetId && !form.logFuel) {
        body.maintenance = {
          type: form.serviceType,
          problem: form.problem.trim() || undefined,
          workDone: form.workDone.trim() || undefined,
          nextDueDate: form.nextDueDate || undefined,
        };
      }
      const res = await api<SpendResult>('/spending/entries', { method: 'POST', body });
      setResult(res);
      setForm(emptyForm());
      setStockLines([]);
      setPurchaseLines([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save');
    } finally {
      setBusy(false);
    }
  };

  const ready = usingPurchase
    ? true
    : form.logFuel
      ? !!form.vehicleId && amount > 0
      : form.assetId
        ? usingStock || amount > 0
        : usingStock ? false : amount > 0;

  /** Why Record spend is still disabled — one plain sentence, shown next to the button. */
  const missing = !ready
    ? usingPurchase
      ? ''
      : form.logFuel
        ? !form.vehicleId ? 'Pick the vehicle to continue.' : 'Enter the amount spent on the fuel.'
        : usingStock && !form.assetId
          ? 'Pick an asset — stock can only be issued to one.'
          : 'Enter an amount, or add stock from the store below.'
    : '';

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
  if (form.logFuel && form.vehicleId) {
    summary.push(`Fuel fill${litres > 0 ? ` — ${litres.toLocaleString()} L` : ''} for ${vehicle?.vehicleNo ?? 'the car'}${form.odometerKm ? ` @ ${Number(form.odometerKm).toLocaleString()} km` : ''}`);
  } else if (form.assetId && amount > 0 && !usingStock && !usingPurchase) {
    summary.push(`Asset cost (${form.costKind}) on ${asset?.assetCode ?? 'the asset'}`);
  }
  if (form.logService && form.assetId && !form.logFuel) summary.push('Service log (no extra cost)');

  if (!canSpend && !canAssets) {
    return (
      <>
        <PageHeader title="Administration Spend" subtitle="Record what the office paid for" />
        <Card><Empty label="You need petty cash or asset rights to record spending." /></Card>
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Administration Spend"
        subtitle="One entry writes the money, the machine or car it was for, and its service record — nothing typed twice"
      />

      {error && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
      )}

      {result && (
        <div className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3">
          <h3 className="font-semibold text-emerald-900 mb-1.5 flex items-center gap-2">
            <span aria-hidden="true" className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-600 text-[11px] font-bold text-white">✓</span>
            Recorded
          </h3>
          <ul className="text-sm text-emerald-900/90 space-y-1 pl-7">
            {result.fuelFill && <li>Fuel fill — {result.fuelFill.litres != null ? `${Number(result.fuelFill.litres).toLocaleString()} L · ` : ''}{Number(result.fuelFill.amount).toLocaleString()} {currency}</li>}
            {result.pettyCash && <li>Petty cash EXPENSE <span className="font-mono font-medium">{result.pettyCash.code}</span> — {Number(result.pettyCash.amount).toLocaleString()} {currency}</li>}
            {result.assetCost && <li>Asset cost row — {result.assetCost.kind}, {Number(result.assetCost.amount).toLocaleString()} {currency}</li>}
            {result.maintenance && <li>Service log <span className="font-mono font-medium">{result.maintenance.code}</span></li>}
            {result.purchases?.map((p) => (
              <li key={`buy-${p.itemCode}`}>{p.itemCode} — {p.quantity} bought, {p.balanceAfter} in the store</li>
            ))}
            {result.stock.map((s) => (
              <li key={s.itemCode}>{s.itemCode} — {s.quantity} issued, {s.balanceAfter} left in the store</li>
            ))}
            {!result.pettyCash && !result.assetCost && !result.maintenance && !result.fuelFill && result.stock.length === 0 && (
              <li className="text-gray-500">Nothing was written — check the entry.</li>
            )}
          </ul>
        </div>
      )}

      <Card className="p-4 sm:p-5">
        {/* -------------------------------------------------- 1 · the money */}
        <Step n={1} title="The money" hint="what left the office, and from where">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <FieldLabel>Date</FieldLabel>
              <Input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
            </div>
            <div className="md:col-span-2">
              <FieldLabel>What was it for?</FieldLabel>
              <Input
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="e.g. Toner drum replacement, 2nd floor printer"
              />
            </div>
            <div>
              <FieldLabel>Paid to</FieldLabel>
              <Input value={form.payee} onChange={(e) => setForm({ ...form, payee: e.target.value })} placeholder="Supplier / person" />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mt-3">
            <div>
              <FieldLabel>Money came from</FieldLabel>
              <Select value={form.paidFrom} onChange={(e) => setForm({ ...form, paidFrom: e.target.value })} disabled={usingStock}>
                <option value="PETTY_CASH">Petty cash</option>
                <option value="OTHER">Already paid (just record it)</option>
              </Select>
              {usingStock && <p className="text-[11px] leading-tight text-gray-400 mt-1">Store stock was paid for when it was bought — no money now.</p>}
            </div>
            <div>
              <FieldLabel required={!usingStock && !usingPurchase}>Amount ({currency})</FieldLabel>
              <Input
                type="number"
                inputMode="decimal"
                min={0}
                value={form.amount}
                disabled={usingStock}
                onChange={(e) => setForm({ ...form, amount: e.target.value })}
                placeholder={usingStock ? 'stock, not money' : usingPurchase ? 'optional — lines price it' : '0'}
              />
            </div>
            <div className="md:col-span-2">
              <FieldLabel>Budget account</FieldLabel>
              <Select value={form.accountId} onChange={(e) => setForm({ ...form, accountId: e.target.value })}>
                <option value="">— none —</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} · ${a.name}` : a.name}</option>)}
              </Select>
              <p className="text-[11px] leading-tight text-gray-400 mt-1">Without an account the spend stays out of the month's budget.</p>
            </div>
          </div>
        </Step>

        {/* --------------------------------------------- 2 · what it was for */}
        <Step n={2} title="What it was for" hint="a machine, or a car's fuel — pick one">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="md:col-span-2">
              <FieldLabel>Asset (optional)</FieldLabel>
              <Select value={form.assetId} disabled={usingPurchase || form.logFuel} onChange={(e) => setForm({ ...form, assetId: e.target.value })}>
                <option value="">— none —</option>
                {assets.map((a) => <option key={a.id} value={a.id}>{a.assetCode} · {a.name}</option>)}
              </Select>
              {form.logFuel
                ? <p className="text-[11px] leading-tight text-gray-400 mt-1">A fuel fill goes on the car below, not on an asset.</p>
                : usingPurchase
                  ? <p className="text-[11px] leading-tight text-gray-400 mt-1">Store purchases are not charged to an asset.</p>
                  : null}
            </div>
            <div>
              <FieldLabel>Kind of spend</FieldLabel>
              <Select
                value={form.costKind}
                disabled={usingStock || usingPurchase || form.logFuel || !form.assetId}
                onChange={(e) => setForm({ ...form, costKind: e.target.value })}
              >
                {COST_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
              </Select>
            </div>
          </div>

          {!form.assetId && amount > 0 && !form.logFuel && !usingStock && !usingPurchase && (
            <p className="text-xs text-gray-500 mt-2">
              No asset chosen — the money goes to petty cash only. Pick a machine to put it on its cost history.
            </p>
          )}

          {/* vehicle fuel fill — one entry writes the money AND the fill */}
          {vehicles.length > 0 && (
            <div className={`mt-4 rounded-lg border p-3 transition-colors ${form.logFuel ? 'border-gold/70 bg-gold/5' : 'border-gray-200'}`}>
              <label className="flex items-center gap-2 text-sm font-medium text-gray-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.logFuel}
                  disabled={usingStock || usingPurchase}
                  onChange={(e) => setForm({ ...form, logFuel: e.target.checked })}
                />
                Fuel fill for a vehicle
                <span className="text-xs font-normal text-gray-400">no trip needed — writes the petty cash expense and the car's fuel record together</span>
              </label>
              {form.logFuel && (
                <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mt-3">
                  <div>
                    <FieldLabel required>Vehicle</FieldLabel>
                    <Select value={form.vehicleId} onChange={(e) => setForm({ ...form, vehicleId: e.target.value })}>
                      <option value="">— choose a vehicle —</option>
                      {vehicles.map((v) => <option key={v.id} value={v.id}>{v.vehicleNo} · {v.brandModel}</option>)}
                    </Select>
                    {vehicle?.currentMileage != null && (
                      <p className="text-[11px] leading-tight text-gray-400 mt-1">On the clock now: {vehicle.currentMileage.toLocaleString()} km.</p>
                    )}
                  </div>
                  <div>
                    <FieldLabel>Litres</FieldLabel>
                    <Input type="number" inputMode="decimal" min={0} step="0.01" placeholder="e.g. 20" value={form.litres} onChange={(e) => setForm({ ...form, litres: e.target.value })} describe="Optional — needed for price per litre and km/L." />
                  </div>
                  <div className="md:col-span-2">
                    <FieldLabel>Odometer (km)</FieldLabel>
                    <Input type="number" inputMode="numeric" min={0} step="1" placeholder="e.g. 342030" value={form.odometerKm} onChange={(e) => setForm({ ...form, odometerKm: e.target.value })} describe="Optional — the reading on the dash now. The distance since the last fill and its km/L come from this; leave blank if you do not know it." />
                  </div>
                  {litres > 0 && amount > 0 && (
                    <p className="md:col-span-4 text-xs text-gray-600">
                      Price per litre: <span className="font-semibold text-gray-800">{Math.round(amount / litres).toLocaleString()} {currency}/L</span>
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </Step>

        {/* ------------------------------------------------ 3 · extra records */}
        <Step n={3} title="Extra records" hint="only if this spend includes them">
          {/* service log */}
          <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
            <input
              type="checkbox"
              checked={form.logService}
              disabled={!form.assetId || usingStock || usingPurchase || form.logFuel}
              onChange={(e) => setForm({ ...form, logService: e.target.checked })}
            />
            Also log this as a service on that asset
            {!form.assetId && !form.logFuel && <span className="text-xs text-gray-400">(pick an asset first)</span>}
          </label>
          {form.logService && (
            <>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mt-3">
                <div>
                  <FieldLabel>Service type</FieldLabel>
                  <Select value={form.serviceType} onChange={(e) => setForm({ ...form, serviceType: e.target.value })}>
                    {SERVICE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                  </Select>
                </div>
                <div>
                  <FieldLabel>Problem</FieldLabel>
                  <Input value={form.problem} onChange={(e) => setForm({ ...form, problem: e.target.value })} />
                </div>
                <div>
                  <FieldLabel>Work done</FieldLabel>
                  <Input value={form.workDone} onChange={(e) => setForm({ ...form, workDone: e.target.value })} />
                </div>
                <div>
                  <FieldLabel>Next service due</FieldLabel>
                  <Input type="date" value={form.nextDueDate} onChange={(e) => setForm({ ...form, nextDueDate: e.target.value })} />
                </div>
              </div>
              <p className="text-[11px] leading-tight text-gray-400 mt-1.5">
                The service record carries no cost of its own — the money above is the cost, so it is counted once.
              </p>
            </>
          )}

          {/* bought into the store */}
          {canStock && (
            <div className="mt-5">
              <p className="text-sm font-medium text-gray-700">
                Bought into the store{' '}
                <span className="text-xs font-normal text-gray-400">(the stock rises; the money is the purchase, not an asset charge)</span>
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
                    <FieldLabel>Item</FieldLabel>
                    <Select value={buy.itemId} onChange={(e) => setBuy({ ...buy, itemId: e.target.value })}>
                      <option value="">— choose an item —</option>
                      {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
                    </Select>
                  </div>
                  <div>
                    <FieldLabel>Quantity</FieldLabel>
                    <Input type="number" inputMode="numeric" min={1} value={buy.quantity} onChange={(e) => setBuy({ ...buy, quantity: Number(e.target.value) })} />
                  </div>
                  <div>
                    <FieldLabel>Unit price ({currency})</FieldLabel>
                    <Input type="number" inputMode="decimal" min={0} placeholder="0" value={buy.unitPrice} onChange={(e) => setBuy({ ...buy, unitPrice: e.target.value })} />
                  </div>
                  <div>
                    <Button variant="ghost" disabled={!buy.itemId || buy.quantity <= 0 || form.logFuel} onClick={addPurchase} className="w-full md:w-auto">Add purchase</Button>
                  </div>
                </div>
              )}
              {form.logFuel && !usingPurchase && (
                <p className="text-[11px] leading-tight text-gray-400 mt-1">Turn off the fuel fill above to buy stock instead — one entry does one job.</p>
              )}
            </div>
          )}

          {/* stock taken from the store */}
          {canStock && (
            <div className="mt-5">
              <p className="text-sm font-medium text-gray-700">
                Stock taken from the store{' '}
                <span className="text-xs font-normal text-gray-400">(already paid for when it was bought — do not enter an amount)</span>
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
                    <FieldLabel>Item</FieldLabel>
                    <Select value={pick.itemId} onChange={(e) => setPick({ ...pick, itemId: e.target.value })}>
                      <option value="">— choose an item —</option>
                      {items.map((i) => (
                        <option key={i.id} value={i.id} disabled={i.balance <= 0}>
                          {i.code} · {i.name} ({i.balance} {i.unit})
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <FieldLabel>Quantity</FieldLabel>
                    <Input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      value={pick.quantity}
                      onChange={(e) => setPick({ ...pick, quantity: Number(e.target.value) })}
                    />
                  </div>
                  <div>
                    <Button variant="ghost" disabled={!pick.itemId || !form.assetId} onClick={addLine} className="w-full md:w-auto">Add usage</Button>
                  </div>
                </div>
              )}
              {!form.assetId && !usingStock && (
                <p className="text-[11px] leading-tight text-gray-400 mt-1">Pick an asset above first — stock can only be issued to a named asset.</p>
              )}
            </div>
          )}
        </Step>

        {/* summary + actions */}
        {summary.length > 0 && (
          <p className="mt-6 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2 text-xs text-gray-600">
            <span className="font-semibold text-gray-700">Will record: </span>
            {summary.join('  ·  ')}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 mt-4">
          {!ready && missing && <span className="text-xs text-gray-400 mr-auto">{missing}</span>}
          <Button variant="ghost" onClick={() => { setForm(emptyForm()); setStockLines([]); setPurchaseLines([]); setError(''); }}>Clear</Button>
          <Button disabled={!ready || busy} onClick={() => void submit()}>
            {busy ? 'Saving…' : 'Record spend'}
          </Button>
        </div>
      </Card>
    </>
  );
}
