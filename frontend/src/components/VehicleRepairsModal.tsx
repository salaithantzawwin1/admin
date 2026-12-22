import { useCallback, useEffect, useState } from 'react';
import { api, hasPermission } from '../api';
import { Modal } from './Modal';
import { VehicleExpenseDeleteDialog } from './VehicleExpenseDeleteDialog';
import { toast } from './Toast';
import { Button, Input } from './ui';
import { fmtDate } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';

interface Repair {
  id: string;
  expenseDate: string;
  amount: number;
  odometerKm: number | null;
  description: string | null;
  pettyCash?: { id: string; code: string; amount: number; date: string } | null;
}

interface RepairsResponse {
  vehicle: { id: string; vehicleNo: string; currentMileage: number };
  repairs: Repair[];
}

export function VehicleRepairsModal({
  vehicle,
  onClose,
  onChanged,
}: {
  vehicle: { id: string; vehicleNo: string; brandModel: string };
  onClose: () => void;
  onChanged: () => void;
}) {
  const canManage = hasPermission('fleet.manage') || hasPermission('pettycash.manage');
  const [repairs, setRepairs] = useState<Repair[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [toRemove, setToRemove] = useState<Repair | null>(null);
  const latest = useLatestRequest();

  const load = useCallback(() => {
    const still = latest.begin();
    api<RepairsResponse>(`/fleet/vehicles/${vehicle.id}/vehicle-repairs`)
      .then((r) => { if (still()) setRepairs(r.repairs); })
      .catch((e) => { if (still()) setError(e instanceof Error ? e.message : 'Failed to load repairs'); });
  }, [vehicle.id, latest]);

  useEffect(load, [load]);

  return (
    <Modal title={`Repairs — ${vehicle.vehicleNo} (${vehicle.brandModel})`} onClose={onClose} wide>
      {toRemove && (
        <VehicleExpenseDeleteDialog
          target={{
            id: toRemove.id,
            kind: 'repair',
            vehicleLabel: `${vehicle.vehicleNo} repair`,
            date: toRemove.expenseDate,
            amount: toRemove.amount,
            description: toRemove.description,
            pettyCash: toRemove.pettyCash ?? null,
          }}
          currency="MMK"
          confirmLabel="Remove repair"
          onClose={() => setToRemove(null)}
          onConfirm={async (note) => {
            await api(`/fleet/vehicles/${vehicle.id}/vehicle-repairs/${toRemove.id}`, { method: 'DELETE', body: { reason: note } });
            toast('Repair removed');
            setToRemove(null);
            load();
            onChanged();
          }}
        />
      )}
      {error && <div className="mb-3 rounded bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{error}</div>}

      {repairs.length === 0 ? (
        <p className="text-sm text-gray-400">No repairs recorded for this vehicle.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">Amount</th>
                <th className="px-3 py-2 font-medium">Odometer</th>
                <th className="px-3 py-2 font-medium">Description</th>
                {canManage && <th className="px-3 py-2 font-medium">Action</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {repairs.map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2 whitespace-nowrap">{fmtDate(r.expenseDate)}</td>
                  <td className="px-3 py-2">{r.amount.toLocaleString()} MMK</td>
                  <td className="px-3 py-2">{r.odometerKm != null ? `${r.odometerKm.toLocaleString()} km` : '—'}</td>
                  <td className="px-3 py-2">{r.description ?? '—'}</td>
                  {canManage && (
                    <td className="px-3 py-2 whitespace-nowrap">
                      <Button variant="danger" title="Remove this repair (audited)" ariaLabel={`Remove repair on ${fmtDate(r.expenseDate)}`} onClick={() => setToRemove(r)}>Remove</Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-3 text-xs text-gray-400">
        Repairs can also be recorded on Spend Entry. Record each repair in one place only.
      </p>
    </Modal>
  );
}