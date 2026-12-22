import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, hasPermission, isDuplicateError, duplicateDialogText } from '../api';
import { Modal } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';
import { VehicleExpenseDeleteDialog } from './VehicleExpenseDeleteDialog';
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
  distanceSincePrevKm: number | null;
  prevKmPerLitre: number | null;
  pettyCash?: { id: string; code: string; amount: number; date: string } | null;
}

interface FuelFillsResponse {
  vehicle: { id: string; vehicleNo: string; currentMileage: number };
  fills: FuelFill[];
}

export function VehicleFuelModal({
  vehicle,
  onClose,
  onChanged,
}: {
  vehicle: { id: string; vehicleNo: string; brandModel: string };
  onClose: () => void;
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
  const [dupBody, setDupBody] = useState<Record<string, unknown> | null>(null);
  const [toRemove, setToRemove] = useState<FuelFill | null>(null);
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

  const postFill = async (body: FuelBody) => {
    const res = await api<{ pettyCash?: { code?: string } | null }>(`/fleet/vehicles/${vehicle.id}/fuel-fills`, {
      method: 'POST',
      body,
    });
    const pcCode = res?.pettyCash?.code;
    toast(canMoney && (body.paidFrom ?? 'PETTY_CASH') === 'PETTY_CASH'
      ? `Fuel fill recorded - petty cash ${pcCode ?? ''} written too.`
      : 'Fuel fill recorded.');
    setDupBody(null);
    setDupMessage('');
    setForm((f) => ({ expenseDate: f.expenseDate, litres: '', amount: '', odometerKm: '', description: '', paidFrom: f.paidFrom }));
    load();
    onChanged();
  };

  const sendFill = async (body: FuelBody): Promise<unknown> => {
    setBusy(true);
    setError(null);
    try {
      await postFill(body);
      return null;
    } catch (e) {
      if (isDuplicateError(e)) {
        setDupMessage(duplicateDialogText(e));
        setDupBody(body);
      } else {
        setError(e instanceof Error ? e.message : 'Failed to save fuel fill');
      }
      return e;
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    const litres = Number(form.litres);
    const amount = Number(form.amount);
    if (!form.expenseDate || !Number.isFinite(litres) || litres <= 0 || !Number.isFinite(amount) || amount <= 0) {
      setError('Date, litres and price are required.');
      return;
    }
    const odo = form.odometerKm === '' ? undefined : Number(form.odometerKm);
    if (odo != null && (!Number.isInteger(odo) || odo < 0)) {
      setError('Odometer must be a whole number of kilometres.');
      return;
    }
    const body: FuelBody = {
      expenseDate: form.expenseDate,
      litres,
      amount,
      odometerKm: odo,
      description: form.description || undefined,
      paidFrom: canMoney ? form.paidFrom : 'OTHER',
    };
    await sendFill(body);
  };

  const resubmitDuplicate = async () => {
    if (!dupBody) return;
    const err = await sendFill({ ...(dupBody as FuelBody), allowDuplicate: true });
    if (err && !isDuplicateError(err)) throw err;
  };

  const newestFirst = [...fills].reverse();
  const byId = new Map(newestFirst.map((f) => [f.id, f]));
  const nextFillOf = (f: FuelFill) => {
    const idx = fills.findIndex((x) => x.id === f.id);
    return idx >= 0 && idx < fills.length - 1 ? fills[idx + 1] : null;
  };

  return (
    <Modal title={`Fuel — ${vehicle.vehicleNo} (${vehicle.brandModel})`} onClose={onClose} wide>
      {toRemove && (
        <VehicleExpenseDeleteDialog
          target={{
            id: toRemove.id,
            kind: 'fuel',
            vehicleLabel: `${vehicle.vehicleNo} fuel fill`,
            date: toRemove.expenseDate,
            amount: toRemove.amount,
            description: toRemove.description,
            pettyCash: toRemove.pettyCash ?? null,
          }}
          currency="MMK"
          confirmLabel="Remove fill"
          extraNote="Removing it also removes it from the km/L history. The removal is audited."
          fallbackMessage="Any petty-cash entry that paid for it is NOT deleted here - delete that on the Petty Cash page if the money itself was wrong."
          onClose={() => setToRemove(null)}
          onConfirm={async (note) => {
            await api(`/fleet/vehicles/${vehicle.id}/fuel-fills/${toRemove.id}`, { method: 'DELETE', body: { reason: note } });
            toast('Fuel fill removed');
            setToRemove(null);
            load();
            onChanged();
          }}
        />
      )}
      {dupBody && (
        <ConfirmDialog
          title="This fuel fill is already on file"
          description={dupMessage}
          confirmLabel="Add it again"
          onConfirm={resubmitDuplicate}
          onClose={() => { setDupBody(null); setDupMessage(''); }}
        />
      )}
      {error && <div className="mb-3 rounded bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{error}</div>}

      <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
        Shortcut note: this fill can also be recorded on Spend Entry. Record it in
        one place only.
      </p>

      {canManage && (
        <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Date</label>
            <Input type="date" value={form.expenseDate} onChange={(e) => setForm((f) => ({ ...f, expenseDate: e.target.value }))} />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Litres</label>
            <Input type="number" step="0.01" min="0" value={form.litres} onChange={(e) => setForm((f) => ({ ...f, litres: e.target.value }))} />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Amount (MMK)</label>
            <Input type="number" step="1" min="0" value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Odometer (km)</label>
            <Input type="number" step="1" min="0" value={form.odometerKm} onChange={(e) => setForm((f) => ({ ...f, odometerKm: e.target.value }))} />
          </div>
          <div className="col-span-2 sm:col-span-4">
            <label className="block text-xs font-medium text-gray-600 mb-1">Description (optional)</label>
            <Input value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} placeholder="e.g. Shell, full tank" />
          </div>
          {canMoney && (
            <div className="col-span-2 sm:col-span-4">
              <label className="block text-xs font-medium text-gray-600 mb-1">Paid from</label>
              <select
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                value={form.paidFrom}
                onChange={(e) => setForm((f) => ({ ...f, paidFrom: e.target.value }))}
              >
                <option value="PETTY_CASH">Petty cash (writes a PC row too)</option>
                <option value="OTHER">Other (no PC row)</option>
              </select>
            </div>
          )}
          <div className="col-span-2 sm:col-span-4 flex justify-end">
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
                {canManage && <th className="px-3 py-2 font-medium">Action</th>}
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
                    {canManage && (
                      <td className="px-3 py-2 whitespace-nowrap">
                        <Button variant="danger" title="Remove this fill (audited)" ariaLabel={`Remove fuel fill on ${fmtDate(f.expenseDate)}`} onClick={() => setToRemove(f)}>Remove</Button>
                      </td>
                    )}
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