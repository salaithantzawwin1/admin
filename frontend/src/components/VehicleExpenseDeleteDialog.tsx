import { Link } from 'react-router-dom';
import { ConfirmDialog } from './ConfirmDialog';

export interface VehicleExpenseDeleteTarget {
  id: string;
  kind: 'fuel' | 'repair';
  vehicleLabel: string;
  date: string;
  amount: number;
  description: string | null;
  pettyCash: { id: string; code: string; amount: number; date: string } | null;
  pcCode?: string | null;
}

export function VehicleExpenseDeleteDialog({
  target,
  currency = 'MMK',
  canOpenPettyCash = true,
  confirmLabel,
  extraNote,
  fallbackMessage,
  onConfirm,
  onClose,
}: {
  target: VehicleExpenseDeleteTarget;
  currency?: string;
  canOpenPettyCash?: boolean;
  confirmLabel?: string;
  extraNote?: string;
  fallbackMessage?: string;
  onConfirm: (note: string) => Promise<void> | void;
  onClose: () => void;
}) {
  const isFuel = target.kind === 'fuel';
  return (
    <ConfirmDialog
      title={isFuel ? 'Delete this fuel fill?' : 'Delete this repair?'}
      description={
        <div className="space-y-2">
          <p>Remove this {isFuel ? 'fuel fill' : 'repair'} for {target.vehicleLabel}. It cannot be restored.</p>
          <ul className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 space-y-0.5">
            <li>Date: {new Date(target.date).toISOString().slice(0, 10)}</li>
            <li>Amount: {target.amount.toLocaleString()} {currency}</li>
            {target.description && <li>Description: {target.description}</li>}
          </ul>
          {extraNote && <p className="text-xs text-gray-500">{extraNote}</p>}
          {target.pettyCash ? (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <p>
                Linked petty-cash row: <span className="font-mono font-medium">{target.pettyCash.code}</span>
                {' '}— {target.pettyCash.amount.toLocaleString()} {currency} on {new Date(target.pettyCash.date).toISOString().slice(0, 10)}.
                {' '}This does not delete the petty-cash row.
              </p>
              {canOpenPettyCash && (
                <Link
                  to={`/petty-cash?code=${encodeURIComponent(target.pettyCash.code)}`}
                  onClick={onClose}
                  className="mt-1 inline-block font-medium text-blue-700 hover:underline"
                >
                  Open in Petty Cash →
                </Link>
              )}
            </div>
          ) : target.pcCode ? (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <p>
                Paid from petty cash ({target.pcCode}). This does not delete the petty cash expense row — correct that row separately on the Petty Cash page.
              </p>
              {canOpenPettyCash && (
                <Link
                  to={`/petty-cash?code=${encodeURIComponent(target.pcCode)}`}
                  onClick={onClose}
                  className="mt-1 inline-block font-medium text-blue-700 hover:underline"
                >
                  Open in Petty Cash →
                </Link>
              )}
            </div>
          ) : fallbackMessage ? (
            <p className="text-xs text-gray-500">{fallbackMessage}</p>
          ) : null}
        </div>
      }
      confirmLabel={confirmLabel ?? 'Delete'}
      variant="danger"
      withNote
      noteRequired
      notePlaceholder="Reason (required)"
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}