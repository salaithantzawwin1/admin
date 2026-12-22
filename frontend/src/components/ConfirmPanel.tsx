import { ReactNode, Ref } from 'react';
import { Button } from './ui';

/**
 * Shared confirmation panel markup for ConfirmDialog and Modal's discard guard.
 * The caller owns the backdrop, role and focus trap (via `panelRef`).
 */
export function ConfirmPanel({
  panelRef,
  role = 'dialog',
  title,
  description,
  children,
  error,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'primary',
  busy = false,
  confirmDisabled = false,
  onCancel,
  onConfirm,
}: {
  panelRef?: Ref<HTMLDivElement>;
  role?: 'dialog' | 'alertdialog';
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  error?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'primary' | 'danger' | 'ghost';
  busy?: boolean;
  confirmDisabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role={role}
      aria-modal="true"
      aria-label={title}
      className="bg-white rounded-xl shadow-xl w-full max-w-md outline-none animate-[modalIn_.15s_ease-out]"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="px-5 py-4 border-b border-gray-100">
        <h2 className="font-semibold text-gray-800">{title}</h2>
      </div>
      <div className="p-5 space-y-3">
        {description && <div className="text-sm text-gray-600">{description}</div>}
        {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
        {children}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" disabled={busy} onClick={onCancel}>{cancelLabel}</Button>
          <Button variant={variant} disabled={busy || confirmDisabled} onClick={onConfirm}>
            {busy ? 'Working…' : confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
