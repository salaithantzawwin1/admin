import { useCallback, useEffect, useState } from 'react';
import { api, hasPermission, isDuplicateError } from '../api';
import { Modal } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';
import { toast } from './Toast';
import { Button, Input } from './ui';
import { fmtDate } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';

interface FuelFill {
  id: string;
  expenseDate: string;
  litres: number | null;
  amount: number;
  pricePerLitre: number | null;
  description: string | null;
  odometerKm: number | null;
  /** km driven since the previous fill (null on the first fill / no readings) */
  distanceSincePrevKm: number | null;
  /** km/L of the previous fill — the fuel it burned to reach this fill */
  prevKmPerLitre: number | null;
}

interface FuelFillsResponse {
  vehicle: { id: string; vehicleNo: string; currentMileage: number };
  fills: FuelFill[];
}

/**
 * Standalone fuel fills for one vehicle — no trip needed. Each fill records
 * date + litres + price (amount) + the odometer reading; the distance to
 * the NEXT fill — and so that fill's km/L — is worked out from the readings
 * here, never typed by hand. Fills also count as fleet expenses server-side.
 */
export function VehicleFuelModal({
  vehicle,
  onClose,
  onChanged,
}: {
  vehicle: { id: string; vehicleNo: string; brandModel: string };
  onClose: () => void;
  /** parent reloads (a fill may have raised the vehicle's odometer) */
  onChanged: () => void;
}) {
  const canManage = hasPermission('fleet.manage') || hasPermission('pettycash.manage');
  const canMoney = hasPermission('pettycash.manage');
  const [fills, setFills] = useState<FuelFill[]>([]);
  const [odometer, setOdometer] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    expenseDate: new Date().toISOString().slice(0, 10),
    litres: '',
    amount: '',
    odometerKm: '',
    description: '',
    paidFrom: 'PETTY_CASH',
  });
  const [busy, setBusy] = useState(false);
  /** The fill body the server refused as a duplicate (409); confirming
   *  resubmits it with allowDuplicate. */
  const [dupBody, setDupBody] = useState<Record<string, unknown> | null>(null);
  const [dupMessage, setDupMessage] = useState('');
  const latest = useLatestRequest();

  const load = useCallback(() => {
    const still = latest.begin();
    api<FuelFillsResponse>(`/fleet/vehicles/${vehicle.id}/fuel-fills`)
      .then((r) => {
        if (!still()) return;
        setFills(r.fills);
        setOdometer(r.vehicle.currentMileage);
      })
      .catch((e) => { if (still()) setError(e instanceof Error ? e.message : 'Failed to load fuel records'); });
  }, [vehicle.id, latest]);

  useEffect(load, [load]);

  type FuelBody = {
    expenseDate: string;
    litres: number;
    amount: number;
    odometerKm?: number;
    description?: string;
    paidFrom: string;
    allowDuplicate?: boolean;
  };

  /** One POST + its bookkeeping; the confirm path reuses it with allowDuplicate. */
  const postFill = async (body: FuelBody) => {
    const res = await api<{ pettyCash?: { code?: string } | null }>(`/fleet/vehicles/${vehicle.id}/fuel-fills`, {
      method: 'POST',
      body,
    });
    const pcCode = res?.pettyCash?.code;
    // a confirmed repeat can also be refused again in rare races — the caller
    // keeps the dialog open and shows the new message
    toast(canMoney && (body.paidFrom ?? 'PETTY_CASH') === 'PETTY_CASH'
      ? `Fuel fill recorded — petty cash ${pcCode ?? ''} written too.`
      : 'Fuel fill recorded.');
    setDupBody(null);
    setDupMessage('');
    setForm((f) => ({ expenseDate: f.expenseDate, litres: '', amount: '', odometerKm: '', description: '', paidFrom: f.paidFrom }));
    load();
    onChanged();
  };

  const submit = async (allowDuplicate = false) => {
    const litres = Number(form.litres);
    const amount = Number(form.amount);
    if (!form.expenseDate || !Number.isFinite(litres) || litres <= 0 || !Number.isFinite(amount) || amount <= 0) {
      setError('Date, litres and price are required.');
      return;
    }
    setBusy(true);
    setError(null);
    const odo = form.odometerKm === '' ? undefined : Number(form.odometerKm);
    if (odo != null && (!Number.isInteger(odo) || odo < 0)) {
      setError('Odometer must be a whole number of kilometres.');
      setBusy(false);
      return;
    }
    const body: FuelBody = {
      expenseDate: form.expenseDate,
      litres,
      amount,
      odometerKm: odo,
      description: form.description || undefined,
      paidFrom: canMoney ? form.paidFrom : 'OTHER',
      ...(allowDuplicate ? { allowDuplicate: true } : {}),
    };
    try {
      await postFill(body);
    } catch (e) {
      if (isDuplicateError(e)) {
        setDupMessage(e instanceof Error ? e.message : '');
        setDupBody(body);
      } else {
        setError(e instanceof Error ? e.message : 'Failed to save fuel fill');
      }
    } finally {
      setBusy(false);
    }
  };

  /** Confirm-path resubmit: the refused fill body, plus allowDuplicate. */
  const resubmitDuplicate = async () => {
    if (!dupBody) return;
    try {
      await postFill({ ...(dupBody as FuelBody), allowDuplicate: true });
    } catch (e) {
      if (isDuplicateError(e)) {
        setDupMessage(e instanceof Error ? e.message : '');
        return;
      }
      throw e;
    }
  };

  // newest first for display; the km/L of a fill is the distance to the fill after it
  const newestFirst = [...fills].reverse();
  const byId = new Map(newestFirst.map((f) => [f.id, f]));
  const nextFillOf = (f: FuelFill) => {
    const idx = fills.findIndex((x) => x.id === f.id);
    return idx >= 0 && idx < fills.length - 1 ? fills[idx + 1] : null;
  };

  return (
    <Modal title={`Fuel — ${vehicle.vehicleNo} (${vehicle.brandModel})`} onClose={onClose} wide>
      {dupBody && (
        <ConfirmDialog
          title="This looks like the same fuel fill again"
          description={dupMessage}
          confirmLabel="Add fill anyway"
          onConfirm={() => resubmitDuplicate()}
          onClose={() => { setDupBody(null); setDupMessage(''); }}
        />
      )}
      {error && <div className="mb-3 rounded bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{error}</div>}

      <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
        Shortcut note: this fill can also be recorded on Spend Entry. Record it in
        ONE place only — entering it twice counts the money twice.
      </p>

      <p className="text-xs text-gray-500 mb-3">
        Current odometer: <span className="font-medium text-gray-700">{odometer != null ? `${odometer.toLocaleString()} km` : '—'}</span>.
        {' '}Record the odometer reading with each fill — the distance driven and km/L are worked out from it.
      </p>

      {canManage && (
        <form
          className="mb-4 grid grid-cols-2 sm:grid-cols-5 gap-2 items-end"
          onSubmit={(e) => { e.preventDefault(); void submit(); }}
        >
          <label className="block">
            <span className="block text-xs text-gray-500 mb-1">Date</span>
            <Input type="date" value={form.expenseDate} onChange={(e) => setForm({ ...form, expenseDate: e.target.value })} required />
          </label>
          <label className="block">
            <span className="block text-xs text-gray-500 mb-1">Litres</span>
            <Input type="number" min={0} step="0.01" placeholder="e.g. 20" value={form.litres} onChange={(e) => setForm({ ...form, litres: e.target.value })} required />
          </label>
          <label className="block">
            <span className="block text-xs text-gray-500 mb-1">Price (MMK)</span>
            <Input type="number" min={0} step="1" placeholder="e.g. 56000" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} required />
          </label>
          <label className="block">
            <span className="block text-xs text-gray-500 mb-1">Odometer (km)</span>
            <Input type="number" min={0} step="1" placeholder="km now" value={form.odometerKm} onChange={(e) => setForm({ ...form, odometerKm: e.target.value })} />
          </label>
          <label className="block">
            <span className="block text-xs text-gray-500 mb-1">Note</span>
            <Input placeholder="optional" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </label>
          {canMoney && (
            <label className="block">
              <span className="block text-xs text-gray-500 mb-1">Money came from</span>
              <select
                className="w-full rounded border border-gray-300 px-2 py-1.5 text-sm"
                value={form.paidFrom}
                onChange={(e) => setForm({ ...form, paidFrom: e.target.value })}
              >
                <option value="PETTY_CASH">Petty cash</option>
                <option value="OTHER">Already paid (just record it)</option>
              </select>
            </label>
          )}
          <div className="col-span-full flex justify-end">
            <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Add Fuel Fill'}</Button>
          </div>
        </form>
      )}

      {fills.length === 0 ? (
        <p className="text-sm text-gray-400">No fuel fills recorded yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">Litres</th>
                <th className="px-3 py-2 font-medium">Price</th>
                <th className="px-3 py-2 font-medium">MMK/L</th>
                <th className="px-3 py-2 font-medium">Odometer</th>
                <th className="px-3 py-2 font-medium">Since last fill</th>
                <th className="px-3 py-2 font-medium">km/L</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {newestFirst.map((f) => {
                const next = nextFillOf(f);
                const kmPerLitre = next && f.odometerKm != null && next.odometerKm != null && f.litres
                  ? (next.odometerKm - f.odometerKm) / f.litres
                  : null;
                void byId;
                return (
                  <tr key={f.id}>
                    <td className="px-3 py-2 whitespace-nowrap">{fmtDate(f.expenseDate)}</td>
                    <td className="px-3 py-2">{f.litres != null ? f.litres.toLocaleString() : '—'}</td>
                    <td className="px-3 py-2">{f.amount.toLocaleString()} MMK</td>
                    <td className="px-3 py-2">{f.pricePerLitre != null ? Math.round(f.pricePerLitre).toLocaleString() : '—'}</td>
                    <td className="px-3 py-2">{f.odometerKm != null ? `${f.odometerKm.toLocaleString()} km` : '—'}</td>
                    <td className="px-3 py-2">
                      {f.distanceSincePrevKm != null ? `${f.distanceSincePrevKm.toLocaleString()} km` : '—'}
                      {f.description ? <span className="text-gray-400"> · {f.description}</span> : ''}
                    </td>
                    <td className="px-3 py-2 font-medium">
                      {kmPerLitre != null && Number.isFinite(kmPerLitre)
                        ? `${kmPerLitre.toLocaleString(undefined, { maximumFractionDigits: 1 })} km/L`
                        : fills[fills.length - 1]?.id === f.id
                          ? <span className="text-gray-400 font-normal">next fill</span>
                          : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
