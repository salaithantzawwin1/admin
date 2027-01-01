import { ReactNode, useEffect, useState } from 'react';
import { Textarea } from './ui';
import { ConfirmPanel } from './ConfirmPanel';
import { useScrollLock, useFocusTrap } from './Modal';

/**
 * In-app styled replacement for window.confirm / window.prompt.
 *
 * - title + description explain the action
 * - optional "note for the requester" textarea (shown when withNote); with
 *   `noteRequired` the confirm button stays disabled until a reason is typed
 *   (money deletions: the reason is written to the audit log)
 * - confirm button uses the given variant (danger for destructive actions)
 * - busy state while the confirm handler runs
 * - if onConfirm throws, the dialog STAYS OPEN and the error is shown inside
 *   (submit errors must never be lost behind a closed dialog)
 */
export function ConfirmDialog({
  title,
  description,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'primary',
  role = 'dialog',
  withNote = false,
  noteRequired = false,
  notePlaceholder = 'Reason / note for the requester (optional)',
  confirmDisabled = false,
  onConfirm,
  onClose,
}: {
  title: string;
  description?: ReactNode;
  /** extra form fields rendered between description and the buttons */
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'primary' | 'danger' | 'ghost';
  /** destructive confirmation prompts can use alertdialog for stronger announcement */
  role?: 'dialog' | 'alertdialog';
  withNote?: boolean;
  /** the note is a required reason — confirm stays disabled while it is empty */
  noteRequired?: boolean;
  /** the form itself is still a no-op (e.g. the same car is still chosen) */
  confirmDisabled?: boolean;
  notePlaceholder?: string;
  onConfirm: (note: string) => Promise<void> | void;
  onClose: () => void;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useScrollLock(true);
  const trapRef = useFocusTrap<HTMLDivElement>(true);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => !busy && e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      await onConfirm(note);
    } catch (e) {
      // keep the dialog open — surface the failure where the user is looking
      setError(e instanceof Error ? e.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4" onMouseDown={onClose}>
      <ConfirmPanel
        panelRef={trapRef}
        role={role}
        title={title}
        description={description}
        error={error || undefined}
        confirmLabel={confirmLabel}
        cancelLabel={cancelLabel}
        variant={variant}
        busy={busy}
        confirmDisabled={confirmDisabled || (noteRequired && !note.trim())}
        onCancel={onClose}
        onConfirm={run}
      >
        {children}
        {(withNote || noteRequired) && (
          <Textarea
            rows={3}
            placeholder={notePlaceholder}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        )}
      </ConfirmPanel>
    </div>
  );
}
